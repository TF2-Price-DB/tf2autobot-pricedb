import Currencies from '@tf2autobot/tf2-currencies';
import type Bot from '../Bot';
import type { Entry } from '../Pricelist';
import everyDaySellAssets from '../everyDaySellAssets';

const sku = '300;6';

function makeBot({
    ids = ['101', '102', '103'],
    limit = 3,
    entries = {},
    reserved = [],
    painted = false
}: {
    ids?: string[];
    limit?: number;
    entries?: Record<string, Partial<Entry>>;
    reserved?: string[];
    painted?: boolean;
} = {}): Bot {
    const prices: Record<string, Partial<Entry>> = {
        [sku]: { sku, enabled: true, intent: 1, sell: new Currencies({ keys: 1 }) },
        ...entries
    };
    return {
        pricelist: { getPrice: ({ priceKey }: { priceKey: string }) => prices[priceKey] ?? null },
        inventoryManager: {
            getInventory: { getItems: { [painted ? `${sku};p123` : sku]: ids.map(id => ({ id })) } },
            amountCanTrade: ({ priceKey }: { priceKey: string }) => (priceKey === sku ? limit : 1)
        },
        options: { normalize: { painted: { our: painted } }, miscSettings: { skipItemsInTrade: { enable: true } } },
        trades: { isInTrade: (id: string) => reserved.includes(id) }
    } as unknown as Bot;
}

test('lists every copy of a sellable item', () => {
    const assets = everyDaySellAssets(makeBot());
    expect(assets.map(asset => asset.assetId)).toEqual(['101', '102', '103']);
    expect(assets.every(asset => asset.currencies.keys === 1)).toBe(true);
});

test('respects sell limits with a stable selection across inventory order changes', () => {
    expect(everyDaySellAssets(makeBot({ ids: ['103', '101', '102'], limit: 2 })).map(asset => asset.assetId)).toEqual([
        '101',
        '102'
    ]);
    expect(everyDaySellAssets(makeBot({ limit: 0 }))).toEqual([]);
});

test('uses an individual asset price without also listing it under the SKU price', () => {
    const assets = everyDaySellAssets(
        makeBot({
            limit: 2,
            entries: { '102': { id: '102', sku, enabled: true, intent: 1, sell: new Currencies({ keys: 5 }) } }
        })
    );
    expect(assets.map(asset => [asset.assetId, asset.currencies.keys])).toEqual([
        ['101', 1],
        ['103', 1],
        ['102', 5]
    ]);
});

test('does not fall back to the SKU price for disabled or buy-only asset entries', () => {
    const assets = everyDaySellAssets(
        makeBot({
            entries: {
                '101': { id: '101', sku, enabled: false, intent: 1 },
                '102': { id: '102', sku, enabled: true, intent: 0 }
            }
        })
    );
    expect(assets.map(asset => asset.assetId)).toEqual(['103']);
});

test('does not publish disabled or buy-only SKU entries', () => {
    for (const entry of [
        { enabled: false, intent: 1 },
        { enabled: true, intent: 0 }
    ]) {
        expect(everyDaySellAssets(makeBot({ entries: { [sku]: entry as Partial<Entry> } }))).toEqual([]);
    }
});

test('skips reserved assets and allows them again when released', () => {
    expect(everyDaySellAssets(makeBot({ reserved: ['102'] })).map(asset => asset.assetId)).toEqual(['101', '103']);
    const bot = makeBot({ reserved: ['102'] });
    bot.options.miscSettings.skipItemsInTrade.enable = false;
    expect(everyDaySellAssets(bot).map(asset => asset.assetId)).toEqual(['101', '102', '103']);
});

test('uses the normalized paint price for every matching asset', () => {
    expect(everyDaySellAssets(makeBot({ painted: true })).map(asset => asset.assetId)).toEqual(['101', '102', '103']);
});

test('does not publish assets missing from the tradable inventory', () => {
    expect(everyDaySellAssets(makeBot({ ids: [] }))).toEqual([]);
});

test('checkout stock limits include assets committed to pending sales', () => {
    expect(everyDaySellAssets(makeBot({ limit: 1, reserved: ['101'] }), true)).toEqual([]);
    expect(everyDaySellAssets(makeBot({ limit: 2, reserved: ['101'] }), true).map(asset => asset.assetId)).toEqual([
        '102'
    ]);
    const bot = makeBot({ limit: 1, reserved: ['101'] });
    bot.options.miscSettings.skipItemsInTrade.enable = false;
    expect(everyDaySellAssets(bot, true)).toEqual([]);
});
