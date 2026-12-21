import axios, { AxiosInstance, AxiosRequestConfig } from 'axios';
import Currencies from '../lib/currencies';
import { Agent } from 'node:https';
import { Readable } from 'node:stream';
import { createHatVersionZ, unparseHatVersionZ } from '../vendor/the-future/createHat';

const AUCTION_UPDATE_LEAD_MS = 45_000;

export interface EveryDaySellAsset {
    assetId: string;
    currencies: Currencies;
}

export interface EveryDayTradeProgress {
    steam64: string;
    trade_request_id?: string;
    stage: 0 | 1 | 2 | 3;
    message: string;
    complete: boolean;
    trade_offer_id: string | null;
}

export interface EveryDayPrice {
    keys: number;
    half_scrap: number;
}

export interface EveryDaySellListing {
    listing_id?: number;
    asset_id: string;
    price: EveryDayPrice;
    hat?: string;
}

export interface EveryDayAuction {
    listing_id: number;
    price: EveryDayPrice;
    initial_price: EveryDayPrice;
    end_at: string;
    half_scrap_per_key: number;
    price_schedule: { at: string; price: EveryDayPrice }[];
    next_price_requirement: { at: string; price: EveryDayPrice } | null;
}

export interface EveryDayCheckoutListing extends EveryDaySellListing {
    auction?: boolean;
}

export interface EveryDayAuctionListing extends EveryDaySellListing {
    auction?: EveryDayAuction;
}

export type EveryDayIgnoredField =
    | 'craftability'
    | 'marketability'
    | 'skin_wear'
    | 'tradability'
    | 'loaner'
    | 'unusual_effect'
    | 'killstreaker'
    | 'sheen'
    | 'paint'
    | 'strange_parts'
    | 'strange_filters'
    | 'spells'
    | 'festivized';

export interface EveryDayBuyInput {
    hat: string;
    ignored_fields: EveryDayIgnoredField[];
    price: EveryDayPrice;
    amount: number;
}

export interface EveryDayBuyListing extends EveryDayBuyInput {
    id: number;
}

interface BuyListingsResponse {
    success: boolean;
    listings: EveryDayBuyListing[];
}

interface ListingsResponse {
    success: boolean;
    listings: EveryDaySellListing[];
}

interface InventoryResponse {
    inventory: Record<string, { hat: string }>;
}

export class EveryDayRequestError extends Error {
    constructor(readonly status: number | undefined, code: string | undefined) {
        super(`EveryDay request failed (${status ?? code ?? 'network error'})`);
    }
}

export class EveryDayInventoryPendingError extends Error {
    constructor(message: string, readonly retryAfterMs: number) {
        super(message);
    }
}

/** Publishes sell assets and buy criteria through EveryDay's v2 listing API. */
export default class EveryDayDriver {
    private readonly http: AxiosInstance;

    private token = '';

    private authentication: Promise<void> | undefined;

    private tokenExpiresAt = 0;

    private lastInventoryRefresh = -Infinity;

    private lastForcedInventoryRefresh = -Infinity;

    private inventorySnapshot: { steam64: string; response: InventoryResponse } | undefined;

    private queue: Promise<unknown> = Promise.resolve();

    private readonly published = new Map<string, EveryDayPrice>();

    constructor(private readonly apiKey: string, baseUrl = 'https://everyday.tf', allowSelfSigned = false) {
        if (!apiKey) throw new Error('EveryDay requires an API key');
        this.http = axios.create({
            baseURL: baseUrl,
            headers: { 'User-Agent': 'TF2AutobotPriceDB@' + process.env.BOT_VERSION },
            timeout: 30000,
            maxRedirects: 0,
            httpsAgent: new Agent({ rejectUnauthorized: !allowSelfSigned })
        });
    }

    openEventStream(signal: AbortSignal): Promise<Readable> {
        return this.request<Readable>({
            method: 'GET',
            url: '/api/events/v2',
            responseType: 'stream',
            headers: { Accept: 'text/event-stream' },
            signal
        });
    }

    async setTradeOfferToken(token: string): Promise<void> {
        if (!/^[A-Za-z0-9_-]{8}$/.test(token)) throw new Error('Invalid EveryDay trade offer token');
        const result = await this.request<{ success: boolean }>({
            method: 'POST',
            url: '/api/v2/trade-offer-token',
            data: { token }
        });
        if (!result.success) throw new Error('EveryDay did not save the trade offer token');
    }

    async makeTradeOfferUrlPublic(): Promise<void> {
        const result = await this.request<{ success: boolean }>({
            method: 'POST',
            url: '/api/v2/trade-offer-url-visibility',
            data: { visibility: 'public' }
        });
        if (!result.success) throw new Error('EveryDay did not save trade offer URL visibility');
    }

    async postTradeProgress(progress: EveryDayTradeProgress): Promise<void> {
        const response = await this.request<{ accepted: boolean }>({
            method: 'POST',
            url: '/api/v2/trade-progress',
            data: progress
        });
        if (!response.accepted) throw new Error('EveryDay did not accept trade progress');
    }

    createOrUpdateListing(assetId: string, currencies: Currencies, steam64: string): Promise<void> {
        const price = EveryDayDriver.toPrice(currencies);
        EveryDayDriver.validateAssetId(assetId);
        return this.enqueue(async () => {
            const previous = this.published.get(assetId);
            if (previous?.keys === price.keys && previous.half_scrap === price.half_scrap) return;
            if (!previous) await this.ensureSellInventory(steam64, [assetId]);
            const config: AxiosRequestConfig = {
                method: 'POST',
                url: '/api/v2/sell-listings',
                data: [{ asset_id: assetId, price }]
            };
            let response: ListingsResponse;
            try {
                response = await this.request<ListingsResponse>(config);
            } catch (err) {
                if (!(err instanceof EveryDayRequestError) || err.status !== 404) throw err;
                this.published.delete(assetId);
                await this.ensureSellInventory(steam64, [assetId], true);
                response = await this.request<ListingsResponse>(config);
            }
            if (!response.success) throw new Error('EveryDay did not publish the sell listing');
            this.published.set(assetId, price);
        });
    }

    syncSellListings(
        assets: EveryDaySellAsset[] | (() => EveryDaySellAsset[]),
        steam64: string,
        onActiveAuctions?: (assetIds: ReadonlySet<string>) => void,
        isReserved?: (assetId: string) => boolean
    ): Promise<number | undefined> {
        return this.enqueue(async () => {
            const [listings, auctions] = await Promise.all([this.loadListings(), this.getAuctions()]);
            const desired = new Map<string, Pick<EveryDaySellListing, 'asset_id' | 'price'>>();
            for (const { assetId, currencies } of typeof assets === 'function' ? assets() : assets) {
                EveryDayDriver.validateAssetId(assetId);
                if (desired.has(assetId)) throw new Error('Duplicate EveryDay asset ID');
                desired.set(assetId, { asset_id: assetId, price: EveryDayDriver.toPrice(currencies) });
            }
            const existing = new Map(listings.map(listing => [listing.asset_id, listing]));
            const currentPrices = new Map(listings.map(listing => [listing.asset_id, listing.price]));
            const now = Date.now();
            const activeAuctions = new Map<string, EveryDayAuction>();
            for (const listing of listings) {
                const auction = auctions.get(listing.listing_id);
                if (auction && Date.parse(auction.end_at) > now) activeAuctions.set(listing.asset_id, auction);
            }
            onActiveAuctions?.(new Set(activeAuctions.keys()));
            let nextUpdate: number | undefined;
            for (const [assetId, auction] of activeAuctions) {
                // Removing the underlying listing would also remove the auction while the offer is pending.
                if (!desired.has(assetId) && !isReserved?.(assetId)) continue;
                const quote = EveryDayDriver.auctionQuote(auction, now);
                desired.set(assetId, { asset_id: assetId, price: quote.price });
                currentPrices.set(assetId, auction.price);
                nextUpdate = Math.min(nextUpdate ?? Infinity, quote.nextUpdate);
            }
            const obsolete = listings.filter(listing => !desired.has(listing.asset_id));
            if (obsolete.length > 0) {
                const removed = await this.request<{ success: boolean }>({
                    method: 'DELETE',
                    url: '/api/v2/sell-listings',
                    params: { asset_ids: obsolete.map(listing => listing.asset_id).join(',') }
                });
                if (!removed.success) throw new Error('EveryDay did not delete obsolete sell listings');
                for (const listing of obsolete) this.published.delete(listing.asset_id);
            }
            const changed = [...desired.values()].filter(listing => {
                const previous = currentPrices.get(listing.asset_id);
                return previous?.keys !== listing.price.keys || previous.half_scrap !== listing.price.half_scrap;
            });
            if (changed.length === 0) return nextUpdate;
            const assetIds = changed.map(listing => listing.asset_id);
            const newAssetIds = assetIds.filter(assetId => !existing.has(assetId));
            if (newAssetIds.length > 0) await this.ensureSellInventory(steam64, newAssetIds);
            const publish = () =>
                this.publishListings('/api/v2/sell-listings', changed, 'EveryDay did not publish sell listings');
            try {
                await publish();
            } catch (err) {
                if (!(err instanceof EveryDayRequestError) || err.status !== 404) throw err;
                await this.ensureSellInventory(steam64, assetIds, true);
                await publish();
            }
            for (const listing of changed) this.published.set(listing.asset_id, listing.price);
            return nextUpdate;
        });
    }

    syncBuyListings(listings: EveryDayBuyInput[]): Promise<void> {
        const desired = new Map<string, EveryDayBuyInput>();
        for (const listing of listings) {
            if (!Number.isInteger(listing.amount) || listing.amount < 1) {
                throw new Error('Invalid EveryDay buy-listing amount');
            }
            // Snapshot caller-owned values before entering the shared write queue.
            const copy = { ...listing, price: { ...listing.price }, ignored_fields: [...listing.ignored_fields] };
            const key = EveryDayDriver.buyKey(copy);
            if (desired.has(key)) throw new Error('Duplicate EveryDay buy criteria');
            desired.set(key, copy);
        }
        return this.enqueue(async () => {
            const listings = await this.getBuyListings();
            const existing = new Map(listings.map(listing => [EveryDayDriver.buyKey(listing), listing]));
            const obsolete = listings.filter(listing => !desired.has(EveryDayDriver.buyKey(listing)));
            if (obsolete.length > 0) {
                const removed = await this.request<{ success: boolean }>({
                    method: 'DELETE',
                    url: '/api/v2/buy-listings',
                    params: { listing_ids: obsolete.map(listing => listing.id).join(',') }
                });
                if (!removed.success) throw new Error('EveryDay did not delete obsolete buy listings');
            }
            const changed = [...desired.entries()]
                .filter(([key, listing]) => {
                    const previous = existing.get(key);
                    return (
                        previous?.amount !== listing.amount ||
                        previous.price.keys !== listing.price.keys ||
                        previous.price.half_scrap !== listing.price.half_scrap
                    );
                })
                .map(([, listing]) => listing);
            if (changed.length === 0) return;
            await this.publishListings('/api/v2/buy-listings', changed, 'EveryDay did not publish buy listings');
        });
    }

    private async publishListings<T>(url: string, listings: T[], failureMessage: string): Promise<void> {
        // Bound request sizes for large pricelists. A proxy may impose a smaller byte
        // limit, so split rejected batches further without retrying a single large item.
        for (let offset = 0; offset < listings.length; offset += 100) {
            const batch = listings.slice(offset, offset + 100);
            let response: { success: boolean };
            try {
                response = await this.request<{ success: boolean }>({ method: 'POST', url, data: batch });
            } catch (err) {
                if (!(err instanceof EveryDayRequestError) || err.status !== 413 || batch.length === 1) throw err;
                const middle = Math.ceil(batch.length / 2);
                await this.publishListings(url, batch.slice(0, middle), failureMessage);
                await this.publishListings(url, batch.slice(middle), failureMessage);
                continue;
            }
            if (!response.success) throw new Error(failureMessage);
        }
    }

    async getBuyListings(): Promise<EveryDayBuyListing[]> {
        const response = await this.request<BuyListingsResponse>({ method: 'GET', url: '/api/v2/buy-listings/my' });
        if (!response.success || !Array.isArray(response.listings))
            throw new Error('EveryDay did not return buy listings');
        return response.listings;
    }

    static buyKey(listing: EveryDayBuyInput): string {
        const props = unparseHatVersionZ(listing.hat.slice(2));
        if (!listing.hat.startsWith('Z^')) throw new Error('Invalid EveryDay buy HAT');
        const ignored = new Set(listing.ignored_fields);
        props.marketHashName = props.marketHashName
            .split(' ')
            .filter(word => word !== 'Non-Craftable' && (!ignored.has('festivized') || word !== 'Festivized'))
            .join(' ');
        if (ignored.has('skin_wear')) {
            props.marketHashName = props.marketHashName.replace(
                / \((?:Factory New|Minimal Wear|Field-Tested|Well-Worn|Battle Scarred)\)$/,
                ''
            );
        }
        if (ignored.has('craftability')) props.craftable = false;
        if (ignored.has('marketability')) props.marketable = false;
        if (ignored.has('tradability')) props.tradable = false;
        if (ignored.has('festivized')) props.festivized = false;
        if (ignored.has('loaner')) props.loaner = false;
        if (ignored.has('unusual_effect')) props.unusualEffects = [];
        if (ignored.has('killstreaker')) props.killstreakers = [];
        if (ignored.has('sheen')) props.sheens = [];
        if (ignored.has('paint')) props.paints = [];
        if (ignored.has('strange_parts')) props.strangeParts = [];
        if (ignored.has('strange_filters')) props.strangeFilters = [];
        if (ignored.has('spells')) props.spells = [];
        return JSON.stringify([createHatVersionZ(props), [...ignored].sort()]);
    }

    getListings(): Promise<EveryDaySellListing[]> {
        return this.enqueue(() => this.loadListings());
    }

    getAuctionListings(): Promise<EveryDayAuctionListing[]> {
        return this.enqueue(async () => {
            const [listings, auctions] = await Promise.all([this.loadListings(), this.getAuctions()]);
            const now = Date.now();
            return listings.map(listing => {
                const auction = auctions.get(listing.listing_id);
                return { ...listing, auction: auction && Date.parse(auction.end_at) > now ? auction : undefined };
            });
        });
    }

    createAuction(
        assetId: string,
        endAt: Date,
        endPrice: EveryDayPrice,
        halfScrapPerKey: number,
        startPrice?: EveryDayPrice
    ): Promise<void> {
        return this.enqueue(async () => {
            const [listings, auctions] = await Promise.all([this.loadListings(), this.getAuctions()]);
            const listing = listings.find(item => item.asset_id === assetId);
            if (!listing?.listing_id) throw new Error('This asset has no EveryDay sell listing');
            const end = endAt.getTime();
            const now = Date.now();
            const active = auctions.get(listing.listing_id);
            if (active && Date.parse(active.end_at) > now) throw new Error('This asset already has an active auction');
            const value = (price: EveryDayPrice): number => price.keys * halfScrapPerKey + price.half_scrap;
            if (!Number.isFinite(end) || end <= now || end > now + 7 * 24 * 60 * 60 * 1000) {
                throw new Error('Auction end must be within the next seven days');
            }
            if (!Number.isInteger(halfScrapPerKey) || halfScrapPerKey < 1 || halfScrapPerKey > 65535) {
                throw new Error('Invalid key rate for EveryDay auctions');
            }
            if (startPrice && (!EveryDayDriver.validPrice(startPrice) || startPrice.half_scrap % 2)) {
                throw new Error('Auction start price must be in whole scrap');
            }
            if (
                !EveryDayDriver.validPrice(endPrice) ||
                endPrice.half_scrap % 2 ||
                value(endPrice) >= value(startPrice ?? listing.price)
            ) {
                throw new Error('Auction end price must be in whole scrap and lower than the starting price');
            }
            const changePrice = startPrice && !EveryDayDriver.samePrice(startPrice, listing.price);
            try {
                if (changePrice) await this.setAuctionListingPrice(assetId, startPrice);
                const response = await this.request<{ success: boolean }>({
                    method: 'POST',
                    url: `/api/v2/auctions/${listing.listing_id}`,
                    data: {
                        end_at: endAt.toISOString().replace(/\.\d{3}Z$/, 'Z'),
                        end_price: endPrice,
                        half_scrap_per_key: halfScrapPerKey
                    }
                });
                if (!response.success) throw new Error('EveryDay did not create the auction');
            } catch (error) {
                if (changePrice) {
                    await this.restoreAuctionListingPrice(listing, startPrice).catch(() => undefined);
                }
                throw error;
            }
        });
    }

    private async setAuctionListingPrice(assetId: string, price: EveryDayPrice): Promise<void> {
        await this.publishListings(
            '/api/v2/sell-listings',
            [{ asset_id: assetId, price }],
            'EveryDay did not update the auction listing price'
        );
        this.published.set(assetId, price);
    }

    private async restoreAuctionListingPrice(listing: EveryDaySellListing, startPrice: EveryDayPrice): Promise<void> {
        const [listings, auctions] = await Promise.all([this.loadListings(), this.getAuctions()]);
        const current = listings.find(candidate => candidate.listing_id === listing.listing_id);
        if (current && !auctions.has(listing.listing_id) && EveryDayDriver.samePrice(current.price, startPrice)) {
            await this.setAuctionListingPrice(listing.asset_id, listing.price);
        }
    }

    private static samePrice(first: EveryDayPrice, second: EveryDayPrice): boolean {
        return first.keys === second.keys && first.half_scrap === second.half_scrap;
    }

    cancelAuction(assetId: string): Promise<boolean> {
        return this.enqueue(async () => {
            const listing = (await this.loadListings()).find(item => item.asset_id === assetId);
            if (!listing?.listing_id) return false;
            const response = await this.request<{ success: boolean; listing_ids: string[] }>({
                method: 'DELETE',
                url: '/api/v2/auctions',
                params: { listing_ids: String(listing.listing_id) }
            });
            if (!response.success || !Array.isArray(response.listing_ids)) {
                throw new Error('EveryDay did not return the cancelled auctions');
            }
            return response.listing_ids.includes(String(listing.listing_id));
        });
    }

    getCheckoutListings(assetIds: readonly string[]): Promise<EveryDayCheckoutListing[]> {
        return this.enqueue(async () => {
            const requested = new Set(assetIds);
            const [listings, auctions] = await Promise.all([this.loadListings(), this.getAuctions()]);
            const now = Date.now();
            const updates: Pick<EveryDaySellListing, 'asset_id' | 'price'>[] = [];
            const quotes = listings
                .filter(listing => requested.has(listing.asset_id))
                .map(listing => {
                    const auction = auctions.get(listing.listing_id);
                    if (!auction || Date.parse(auction.end_at) <= now) return listing;
                    const { price } = EveryDayDriver.auctionQuote(auction, now);
                    if (auction.price.keys !== price.keys || auction.price.half_scrap !== price.half_scrap) {
                        updates.push({ asset_id: listing.asset_id, price });
                    }
                    return { ...listing, price, auction: true };
                });
            if (updates.length) {
                await this.publishListings('/api/v2/sell-listings', updates, 'EveryDay did not publish auction prices');
                for (const { asset_id, price } of updates) this.published.set(asset_id, price);
            }
            return quotes;
        });
    }

    private async loadListings(): Promise<EveryDaySellListing[]> {
        const response = await this.request<ListingsResponse>({ method: 'GET', url: '/api/v2/sell-listings/my' });
        if (!response.success || !Array.isArray(response.listings)) {
            throw new Error('EveryDay did not return sell listings');
        }
        return response.listings;
    }

    private async getAuctions(): Promise<Map<number, EveryDayAuction>> {
        const response = await this.request<{ success: boolean; auctions: EveryDayAuction[] }>({
            method: 'GET',
            url: '/api/v2/auctions/my'
        });
        if (!response.success || !Array.isArray(response.auctions)) {
            throw new Error('EveryDay did not return active auctions');
        }
        const auctions = new Map<number, EveryDayAuction>();
        for (const auction of response.auctions) {
            if (
                !Number.isSafeInteger(auction?.listing_id) ||
                auction.listing_id <= 0 ||
                !Number.isFinite(Date.parse(auction.end_at)) ||
                !Number.isInteger(auction.half_scrap_per_key) ||
                auction.half_scrap_per_key <= 0 ||
                !EveryDayDriver.validPrice(auction.initial_price) ||
                !EveryDayDriver.validPrice(auction.price) ||
                (auction.next_price_requirement != null &&
                    (!Number.isFinite(Date.parse(auction.next_price_requirement.at)) ||
                        !EveryDayDriver.validPrice(auction.next_price_requirement.price))) ||
                !Array.isArray(auction.price_schedule) ||
                auction.price_schedule.some(
                    point => !Number.isFinite(Date.parse(point?.at)) || !EveryDayDriver.validPrice(point.price)
                )
            ) {
                throw new Error('EveryDay returned an invalid auction');
            }
            auctions.set(auction.listing_id, auction);
        }
        return auctions;
    }

    private static validPrice(price: EveryDayPrice | undefined): boolean {
        return [price?.keys, price?.half_scrap].every(value => Number.isInteger(value) && value >= 0 && value <= 65535);
    }

    private static auctionQuote(auction: EveryDayAuction, now: number): { price: EveryDayPrice; nextUpdate: number } {
        const expiresAt = Date.parse(auction.end_at);
        const priceHorizon = now + AUCTION_UPDATE_LEAD_MS;
        let scheduled = auction.initial_price;
        let lastUpdate = -Infinity;
        let nextUpdate = expiresAt;
        for (const point of auction.price_schedule) {
            const at = Date.parse(point.at);
            if (at >= expiresAt) continue;
            if (at <= priceHorizon && at >= lastUpdate) {
                scheduled = point.price;
                lastUpdate = at;
            } else if (at > priceHorizon) {
                nextUpdate = Math.min(nextUpdate, at - AUCTION_UPDATE_LEAD_MS);
            }
        }
        const value = (price: EveryDayPrice): number => price.keys * auction.half_scrap_per_key + price.half_scrap;
        // A manually lowered listing must never be raised during its auction.
        let price = value(auction.price) < value(scheduled) ? auction.price : scheduled;
        const requirement = auction.next_price_requirement;
        if (requirement && value(requirement.price) < value(price)) {
            const at = Date.parse(requirement.at);
            if (at < expiresAt) {
                if (at <= priceHorizon) price = requirement.price;
                else nextUpdate = Math.min(nextUpdate, at - AUCTION_UPDATE_LEAD_MS);
            }
        }
        return { price: { keys: price.keys, half_scrap: Math.floor(price.half_scrap / 2) * 2 }, nextUpdate };
    }

    deleteListing(assetId: string): Promise<void> {
        EveryDayDriver.validateAssetId(assetId);
        return this.enqueue(async () => {
            const response = await this.request<{ success: boolean }>({
                method: 'DELETE',
                url: '/api/v2/sell-listings',
                params: { asset_ids: assetId }
            });
            if (!response.success) throw new Error('EveryDay did not delete the sell listing');
            this.published.delete(assetId);
        });
    }

    deleteAllListings(): Promise<void> {
        return this.enqueue(async () => {
            const failures: unknown[] = [];
            for (const intent of ['sell', 'buy']) {
                try {
                    const response = await this.request<{ success: boolean }>({
                        method: 'DELETE',
                        url: `/api/v2/${intent}-listings/my`
                    });
                    if (!response.success) throw new Error(`EveryDay did not delete ${intent} listings`);
                    if (intent === 'sell') this.published.clear();
                } catch (err) {
                    failures.push(err);
                }
            }
            if (failures.length > 0) throw failures[0];
        });
    }

    refreshInventory(steam64: string): Promise<void> {
        return this.enqueue(() => this.refreshInventoryNow(steam64));
    }

    static toPrice(currencies: Currencies): EveryDayPrice {
        // Refined prices use TF2's truncated decimal notation, e.g. 0.11 ref = one scrap.
        const halfScrap = Currencies.toHalfScrap(currencies.metal);
        if (
            !Number.isInteger(currencies.keys) ||
            currencies.keys < 0 ||
            !Number.isFinite(currencies.metal) ||
            currencies.metal < 0 ||
            halfScrap < 0
        ) {
            throw new Error('Invalid EveryDay sell-listing price');
        }
        return { keys: currencies.keys, half_scrap: halfScrap };
    }

    private async ensureSellInventory(steam64: string, assetIds: string[], forceRefresh = false): Promise<void> {
        if (!/^7656119\d{10}$/.test(steam64)) throw new Error('Invalid EveryDay Steam ID');
        const containsAssets = (response: InventoryResponse): boolean => {
            if (!response?.inventory || typeof response.inventory !== 'object' || Array.isArray(response.inventory)) {
                throw new Error('EveryDay did not return an inventory');
            }
            return assetIds.every(assetId => Object.prototype.hasOwnProperty.call(response.inventory, assetId));
        };
        if (!forceRefresh && Date.now() - this.lastInventoryRefresh < 60000) {
            const snapshot = this.inventorySnapshot;
            if (snapshot?.steam64 === steam64 && containsAssets(snapshot.response)) return;
        }
        if (!forceRefresh) {
            const cached = await this.loadFreshInventory(steam64, '6h');
            if (cached && containsAssets(cached)) return;
        }
        // A cached inventory can predate a completed trade. Reading it must not
        // consume the rate limit for the fresh refresh needed to discover new assets.
        const refreshed = await this.loadFreshInventory(steam64, '0');
        const retryAfterMs = Math.max(1000, this.lastForcedInventoryRefresh + 60000 - Date.now());
        if (!refreshed)
            throw new EveryDayInventoryPendingError('EveryDay inventory refresh is cooling down', retryAfterMs);
        if (!containsAssets(refreshed))
            throw new EveryDayInventoryPendingError(
                'EveryDay inventory is still missing sell-listing assets after refresh',
                retryAfterMs
            );
    }

    private async refreshInventoryNow(steam64: string): Promise<void> {
        if (!/^7656119\d{10}$/.test(steam64)) throw new Error('Invalid EveryDay Steam ID');
        await this.loadFreshInventory(steam64);
    }

    private async loadFreshInventory(steam64: string, maxAge = '0'): Promise<InventoryResponse | undefined> {
        const lastAttempt = maxAge === '0' ? this.lastForcedInventoryRefresh : this.lastInventoryRefresh;
        if (Date.now() - lastAttempt < 60000) return undefined;
        // Count failed attempts too, so unavailable inventories cannot cause a refresh loop.
        this.lastInventoryRefresh = Date.now();
        if (maxAge === '0') this.lastForcedInventoryRefresh = this.lastInventoryRefresh;
        this.inventorySnapshot = undefined;
        const response = await this.request<InventoryResponse>({
            method: 'GET',
            url: `/api/v2/inventories/${steam64}/${maxAge}/refresh`
        });
        this.inventorySnapshot = { steam64, response };
        return response;
    }

    private static validateAssetId(assetId: string): void {
        if (!/^[1-9]\d*$/.test(assetId)) {
            throw new Error('Invalid EveryDay asset ID');
        }
    }

    // Keep writes ordered so an earlier publish cannot finish after a deletion.
    private enqueue<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.queue.then(operation);
        this.queue = result.catch(() => undefined);
        return result;
    }

    private authenticate(): Promise<void> {
        if (this.authentication === undefined) {
            this.authentication = this.authenticateNow().finally(() => {
                this.authentication = undefined;
            });
        }
        return this.authentication;
    }

    private async authenticateNow(): Promise<void> {
        const response = await this.http.post<{ token: string }>('/api/v2/auth', undefined, {
            headers: { 'X-API-KEY': this.apiKey }
        });
        if (typeof response.data.token !== 'string' || !response.data.token) {
            throw new Error('EveryDay returned an invalid authentication token');
        }
        this.token = response.data.token;
        // EveryDay tokens last 15 minutes; renew with a minute to spare.
        this.tokenExpiresAt = Date.now() + 14 * 60 * 1000;
    }

    private authorizedConfig(config: AxiosRequestConfig): AxiosRequestConfig {
        return {
            ...config,
            headers: { ...config.headers, Authorization: `Bearer ${this.token}` },
            // The SSE endpoint authenticates its listener token through the query string.
            ...(config.url === '/api/events/v2' ? { params: { token: this.token } } : {})
        };
    }

    private async request<T>(config: AxiosRequestConfig): Promise<T> {
        try {
            if (Date.now() >= this.tokenExpiresAt) await this.authenticate();
            try {
                return (await this.http.request<T>(this.authorizedConfig(config))).data;
            } catch (err) {
                if (axios.isAxiosError(err) && config.responseType === 'stream') {
                    const response: unknown = err.response?.data;
                    if (response instanceof Readable) response.destroy();
                }
                if (!axios.isAxiosError(err) || err.response?.status !== 401) throw err;
                this.tokenExpiresAt = 0;
                await this.authenticate();
                return (await this.http.request<T>(this.authorizedConfig(config))).data;
            }
        } catch (err) {
            // Axios errors include request headers. Never pass API keys or tokens to the logger.
            if (axios.isAxiosError(err)) {
                const response: unknown = err.response?.data;
                if (config.responseType === 'stream' && response instanceof Readable) response.destroy();
                throw new EveryDayRequestError(err.response?.status, err.code);
            }
            throw err;
        }
    }
}
