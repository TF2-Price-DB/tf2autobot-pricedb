import type { Readable } from 'node:stream';
import SteamID from 'steamid';
import * as v from 'valibot';
import type Bot from './Bot';
import type EveryDayDriver from './EveryDayDriver';
import EveryDayCheckoutCart from './Carts/EveryDayCheckoutCart';
import EveryDayBuyCheckoutCart from './Carts/EveryDayBuyCheckoutCart';
import EveryDayEvents from '../lib/everyDayEvents';
import log from '../lib/logger';

const jsonArraySchema = v.pipe(v.string(), v.parseJson(), v.array(v.unknown()));

const envelopeSchema = v.object({
    steam64s: v.nullable(v.array(v.string())),
    message: v.string()
});

const messageTypeSchema = v.object({
    type: v.string(),
    listing_type: v.optional(v.string())
});

const checkoutFields = {
    type: v.literal('trade_request'),
    trade_request_id: v.nullish(v.pipe(v.string(), v.regex(/^[0-9a-f]{32}$/))),
    requester_steam64: v.pipe(v.string(), v.regex(/^7656119\d{10}$/)),
    trade_offer_url: v.string()
};

const sellCheckoutSchema = v.pipe(
    v.object({
        ...checkoutFields,
        listing_type: v.literal('sell'),
        asset_ids: v.pipe(v.array(v.pipe(v.string(), v.regex(/^[1-9]\d*$/))), v.nonEmpty()),
        quantity: v.number()
    }),
    v.check(request => request.quantity === request.asset_ids.length, 'Checkout quantity must match the assets'),
    v.check(request => new Set(request.asset_ids).size === request.asset_ids.length, 'Checkout assets must be unique')
);

const buyCheckoutSchema = v.object({
    ...checkoutFields,
    listing_type: v.literal('buy'),
    listing_id: v.pipe(v.number(), v.integer(), v.minValue(1)),
    quantity: v.pipe(v.number(), v.integer(), v.minValue(1))
});

const checkoutSchema = v.variant('listing_type', [sellCheckoutSchema, buyCheckoutSchema]);

export default class EveryDayCheckout {
    private connection: AbortController | undefined;

    private stream: Readable | undefined;

    private reconnectTimer: NodeJS.Timeout | undefined;

    private running = false;

    private readonly pendingRequests = new Set<string>();

    constructor(private readonly bot: Bot, private readonly driver: EveryDayDriver) {}

    start(): void {
        if (this.running || !this.available) return;
        this.running = true;
        void this.connect();
    }

    stop(): void {
        this.running = false;
        clearTimeout(this.reconnectTimer);
        this.connection?.abort();
        this.stream?.destroy();
        this.connection = undefined;
        this.stream = undefined;
    }

    private get available(): boolean {
        return this.bot.isReady && !this.bot.isHalted && !this.bot.botManager.isStopping;
    }

    private async connect(): Promise<void> {
        if (!this.running || !this.available) return;
        const connection = new AbortController();
        this.connection = connection;
        let finished = false;
        const reconnect = (): void => {
            if (finished) return;
            finished = true;
            connection.abort();
            if (this.connection !== connection) return;
            if (!this.running) return;
            this.stream?.destroy();
            this.stream = undefined;
            this.reconnectTimer = setTimeout(() => void this.connect(), 3000);
        };
        try {
            const stream = await this.driver.openEventStream(connection.signal);
            if (this.connection !== connection || !this.running) {
                stream.destroy();
                return;
            }
            this.stream = stream;
            const parser = new EveryDayEvents(data => this.handleMessages(data));
            stream.setEncoding('utf8');
            stream.on('data', (chunk: string) => {
                if (finished || this.connection !== connection || !this.running) return;
                try {
                    parser.push(chunk);
                } catch {
                    log.warn('EveryDay checkout received an invalid event stream');
                    reconnect();
                }
            });
            stream.on('error', () => reconnect());
            stream.on('end', reconnect);
            stream.on('close', reconnect);
        } catch {
            // Stream errors can contain authenticated URLs. Do not log the original error.
            if (this.connection === connection && this.running) {
                log.warn('EveryDay checkout event stream disconnected; reconnecting');
            }
            reconnect();
        }
    }

    private handleMessages(data: string): void {
        if (!this.running || !this.available) return;
        try {
            const envelopes = v.parse(jsonArraySchema, data);
            const steam64 = this.bot.client.steamID.getSteamID64();
            for (const envelope of envelopes) {
                const result = v.safeParse(envelopeSchema, envelope);
                if (!result.success) continue;
                const { steam64s, message } = result.output;
                if (!steam64s?.includes(steam64)) continue;
                const requests = v.parse(jsonArraySchema, message);
                for (const request of requests) {
                    try {
                        this.enqueue(request);
                    } catch {
                        log.warn('EveryDay checkout rejected an invalid or unavailable trade request');
                    }
                }
            }
        } catch {
            log.warn('EveryDay checkout received an invalid message');
        }
    }

    private enqueue(value: unknown): void {
        const message = v.safeParse(messageTypeSchema, value);
        if (
            !message.success ||
            message.output.type !== 'trade_request' ||
            (message.output.listing_type !== 'sell' && message.output.listing_type !== 'buy')
        )
            return;
        const request = v.parse(checkoutSchema, value);
        const { requester_steam64: requester, trade_offer_url: tradeUrl, trade_request_id: requestId } = request;
        const partner = new SteamID(requester);
        const url = new URL(tradeUrl);
        const token = url.searchParams.get('token');
        if (
            !partner.isValid() ||
            requester === this.bot.client.steamID.getSteamID64() ||
            url.protocol !== 'https:' ||
            url.hostname !== 'steamcommunity.com' ||
            url.port !== '' ||
            url.username !== '' ||
            url.password !== '' ||
            url.pathname !== '/tradeoffer/new/' ||
            url.searchParams.getAll('partner').length !== 1 ||
            url.searchParams.get('partner') !== String(partner.accountid) ||
            url.searchParams.getAll('token').length !== 1 ||
            !token
        )
            throw new Error('EveryDay checkout trade URL does not match the requester');
        if (requestId && this.pendingRequests.has(requestId)) return;
        // Progress has its own ordered queue so listing syncs and API outages cannot delay the trade.
        let updates = Promise.resolve();
        let complete = false;
        const report: EveryDayCheckoutCart['onProgress'] = (stage, message, done, tradeOfferId) => {
            if (complete) return;
            complete = done;
            if (done && requestId) this.pendingRequests.delete(requestId);
            const progress = {
                steam64: requester,
                ...(requestId && { trade_request_id: requestId }),
                stage,
                message: [...message.replace(/\s+/g, ' ').trim()].slice(0, 140).join(''),
                complete: done,
                trade_offer_id: stage === 3 && done ? tradeOfferId ?? null : null
            };
            updates = updates
                .then(() => this.driver.postTradeProgress(progress))
                .catch(() => {
                    // Do not expose authenticated request headers or URLs in the logger.
                    log.warn('EveryDay checkout could not report trade progress');
                });
        };
        if (this.bot.handler.cartQueue.getPosition(partner) !== -1 || this.bot.trades.getActiveOffer(partner)) {
            // Legacy progress could accidentally close the original checkout.
            if (requestId) report(1, 'Please finish your existing trade before starting another checkout.', true);
            return;
        }
        const cart =
            request.listing_type === 'sell'
                ? new EveryDayCheckoutCart(partner, token, this.bot, this.driver, request.asset_ids)
                : new EveryDayBuyCheckoutCart(
                      partner,
                      token,
                      this.bot,
                      this.driver,
                      request.listing_id,
                      request.quantity
                  );
        if (requestId) this.pendingRequests.add(requestId);
        cart.onProgress = report;
        report(1, 'Checkout acknowledged; waiting in the trade queue', false);
        if (this.bot.handler.cartQueue.enqueue(cart, false, false) === -1) {
            report(1, 'Unable to queue checkout: you already have a trade in the queue.', true);
        }
    }
}
