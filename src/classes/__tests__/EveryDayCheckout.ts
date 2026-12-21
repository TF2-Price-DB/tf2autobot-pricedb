import { PassThrough } from 'node:stream';
import type Bot from '../Bot';
import type EveryDayDriver from '../EveryDayDriver';
import type { EveryDayTradeProgress } from '../EveryDayDriver';
import EveryDayCheckout from '../EveryDayCheckout';
import EveryDayCheckoutCart from '../Carts/EveryDayCheckoutCart';
import EveryDayBuyCheckoutCart from '../Carts/EveryDayBuyCheckoutCart';

jest.mock('../Carts/EveryDayCheckoutCart');
jest.mock('../Carts/EveryDayBuyCheckoutCart');
jest.mock('../../lib/logger', () => ({ __esModule: true, default: { warn: jest.fn() } }));

const buyer = '76561198000000001';
const owner = '76561198000000000';
const requestId = '0123456789abcdef0123456789abcdef';
const request = {
    type: 'trade_request',
    listing_type: 'sell',
    listing_id: 2,
    quantity: 2,
    requester_steam64: buyer,
    trade_offer_url: 'https://steamcommunity.com/tradeoffer/new/?partner=39734273&token=trade-token',
    asset_ids: ['101', '102']
};

function setup() {
    const stream = new PassThrough();
    const openEventStream = jest.fn().mockResolvedValue(stream);
    const enqueue = jest.fn<number, [EveryDayCheckoutCart, boolean, boolean]>().mockReturnValue(0);
    const getPosition = jest.fn().mockReturnValue(-1);
    const getActiveOffer = jest.fn().mockReturnValue(null);
    const bot = {
        isReady: true,
        isHalted: false,
        botManager: { isStopping: false },
        client: { steamID: { getSteamID64: () => owner } },
        handler: { cartQueue: { enqueue, getPosition } },
        trades: { getActiveOffer }
    } as unknown as Bot;
    const postTradeProgress = jest.fn<Promise<void>, [EveryDayTradeProgress]>().mockResolvedValue(undefined);
    const checkout = new EveryDayCheckout(bot, { openEventStream, postTradeProgress } as unknown as EveryDayDriver);
    return { checkout, bot, stream, openEventStream, enqueue, getPosition, getActiveOffer, postTradeProgress };
}

function event(requests: unknown[], steam64s: string[] | null = [owner]): string {
    return `data: ${JSON.stringify([{ steam64s, message: JSON.stringify(requests) }])}\n\n`;
}

beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
});
afterEach(() => {
    jest.useRealTimers();
});

async function start(checkout: EveryDayCheckout): Promise<void> {
    checkout.start();
    await Promise.resolve();
}

test('queues exact assets for the authenticated buyer using the trade token', async () => {
    const { checkout, stream, enqueue } = setup();
    await start(checkout);
    stream.write(event([request]));
    expect(EveryDayCheckoutCart).toHaveBeenCalledWith(
        expect.objectContaining({ accountid: 39734273 }),
        'trade-token',
        expect.anything(),
        expect.anything(),
        ['101', '102']
    );
    expect(enqueue).toHaveBeenCalledWith(expect.any(EveryDayCheckoutCart), false, false);
    checkout.stop();
});

test.each(['sell', 'buy'])('reports the %s request ID through offer completion', async listing_type => {
    const { checkout, stream, enqueue, postTradeProgress } = setup();
    await start(checkout);
    stream.write(event([{ ...request, listing_type, trade_request_id: requestId }]));
    const cart = enqueue.mock.calls[0][0];
    cart.onProgress(2, 'Preparing', false);
    cart.onProgress(3, 'Sent', true, '98765');
    await jest.advanceTimersByTimeAsync(0);
    expect(postTradeProgress).toHaveBeenCalledTimes(3);
    for (const stage of [1, 2, 3]) {
        expect(postTradeProgress).toHaveBeenNthCalledWith(
            stage,
            expect.objectContaining({
                steam64: buyer,
                trade_request_id: requestId,
                stage,
                complete: stage === 3,
                trade_offer_id: stage === 3 ? '98765' : null
            })
        );
    }
    checkout.stop();
});

test('rejects only the second checkout for a busy partner and ignores a replay of the first', async () => {
    const { checkout, stream, enqueue, getPosition, postTradeProgress } = setup();
    await start(checkout);
    const first = { ...request, trade_request_id: requestId };
    const second = { ...request, trade_request_id: 'a'.repeat(32) };
    stream.write(event([first]));
    getPosition.mockReturnValue(0);
    stream.write(event([first, second]));
    await jest.advanceTimersByTimeAsync(0);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(postTradeProgress).toHaveBeenCalledTimes(2);
    expect(postTradeProgress).toHaveBeenLastCalledWith(
        expect.objectContaining({ trade_request_id: second.trade_request_id, complete: true, trade_offer_id: null })
    );
    checkout.stop();
});

test.each([undefined, null])('keeps legacy progress for request ID %s', async (trade_request_id: null | undefined) => {
    const { checkout, stream, postTradeProgress } = setup();
    await start(checkout);
    stream.write(event([{ ...request, trade_request_id }]));
    await jest.advanceTimersByTimeAsync(0);
    expect(postTradeProgress).toHaveBeenCalledWith(expect.objectContaining({ steam64: buyer }));
    expect(postTradeProgress.mock.calls[0][0]).not.toHaveProperty('trade_request_id');
    checkout.stop();
});

test.each([
    { trade_request_id: 'abcd' },
    { trade_request_id: 'A'.repeat(32) },
    { trade_request_id: 1 },
    { quantity: 1 },
    { quantity: '2' },
    { asset_ids: [] },
    { asset_ids: [101, 102] },
    { requester_steam64: 123 },
    { asset_ids: ['101', '101'] },
    { asset_ids: ['not-an-id', '102'] },
    { requester_steam64: owner },
    { trade_offer_url: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=x' },
    { trade_offer_url: 'https://steamcommunity.com.evil.invalid/tradeoffer/new/?partner=39734273&token=x' },
    { trade_offer_url: 'https://steamcommunity.com/tradeoffer/new/?partner=39734273' },
    { trade_offer_url: 'https://steamcommunity.com/tradeoffer/new/?partner=39734273&partner=1&token=x' }
])('rejects invalid checkout details %s', async changes => {
    const { checkout, stream, enqueue } = setup();
    await start(checkout);
    stream.write(event([{ ...request, ...changes }]));
    expect(enqueue).not.toHaveBeenCalled();
    checkout.stop();
});

test.each([
    'invalid json',
    JSON.stringify({ steam64s: [owner], message: JSON.stringify([request]) }),
    JSON.stringify([{ steam64s: owner, message: JSON.stringify([request]) }]),
    JSON.stringify([{ steam64s: [owner], message: JSON.stringify(request) }]),
    JSON.stringify([{ steam64s: [owner], message: [request] }])
])('rejects malformed event payloads and processes the next event: %s', async data => {
    const { checkout, stream, enqueue } = setup();
    await start(checkout);
    stream.write(`data: ${data}\n\n`);
    expect(enqueue).not.toHaveBeenCalled();
    stream.write(event([request]));
    expect(enqueue).toHaveBeenCalledTimes(1);
    checkout.stop();
});

test('ignores other message types, broadcasts and messages for another bot', async () => {
    const { checkout, stream, enqueue } = setup();
    await start(checkout);
    stream.write(event([{ type: 'price_update' }, { ...request, listing_type: 'unknown' }]));
    stream.write(event([request], [buyer]));
    stream.write(event([request], null));
    expect(enqueue).not.toHaveBeenCalled();
    checkout.stop();
});

test.each(['queued', 'active'])('does not duplicate a buyer with an existing %s trade', async state => {
    const { checkout, stream, enqueue, getPosition, getActiveOffer } = setup();
    if (state === 'queued') getPosition.mockReturnValue(0);
    else getActiveOffer.mockReturnValue('offer-1');
    await start(checkout);
    stream.write(event([request]));
    expect(enqueue).not.toHaveBeenCalled();
    checkout.stop();
});

test('reconnects once after close and keeps a healthy stream open across token expiry', async () => {
    const { checkout, stream, openEventStream } = setup();
    const renewed = new PassThrough();
    openEventStream.mockResolvedValueOnce(stream).mockResolvedValue(renewed);
    await start(checkout);
    stream.emit('end');
    stream.emit('close');
    await jest.advanceTimersByTimeAsync(3000);
    expect(openEventStream).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(14 * 60 * 1000 + 3000);
    expect(openEventStream).toHaveBeenCalledTimes(2);
    checkout.stop();
});

test('aborts an in-flight connection and destroys a stream that arrives after stop', async () => {
    const { checkout, stream, openEventStream, enqueue } = setup();
    let finish: (value: PassThrough) => void;
    openEventStream.mockReturnValue(
        new Promise(resolve => {
            finish = resolve;
        })
    );
    checkout.start();
    const [signal] = openEventStream.mock.calls[0] as [AbortSignal];
    checkout.stop();
    expect(signal.aborted).toBe(true);
    finish(stream);
    await Promise.resolve();
    expect(stream.destroyed).toBe(true);
    expect(enqueue).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
});

test('stopped or halted bots do not act on checkout messages', async () => {
    const { checkout, bot, stream, enqueue } = setup();
    await start(checkout);
    Object.assign(bot, { isHalted: true });
    stream.write(event([request]));
    expect(enqueue).not.toHaveBeenCalled();
    checkout.stop();
});

test('queues a buy order by listing ID and quantity without seller asset IDs', async () => {
    const { checkout, stream, enqueue } = setup();
    await start(checkout);
    stream.write(event([{ ...request, listing_type: 'buy', quantity: 1, asset_ids: undefined }]));
    expect(EveryDayBuyCheckoutCart).toHaveBeenCalledWith(
        expect.objectContaining({ accountid: 39734273 }),
        'trade-token',
        expect.anything(),
        expect.anything(),
        2,
        1
    );
    expect(enqueue).toHaveBeenCalledWith(expect.any(EveryDayBuyCheckoutCart), false, false);
    checkout.stop();
});

test.each([{ listing_id: 0 }, { listing_id: '2' }, { quantity: 0 }, { quantity: 1.5 }])(
    'rejects invalid buy checkout details %s',
    async changes => {
        const { checkout, stream, enqueue } = setup();
        await start(checkout);
        stream.write(event([{ ...request, listing_type: 'buy', ...changes }]));
        expect(enqueue).not.toHaveBeenCalled();
        checkout.stop();
    }
);
