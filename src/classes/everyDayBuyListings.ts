import SKU from '@tf2autobot/tf2-sku';
import type Bot from './Bot';
import EveryDayDriver, { EveryDayBuyInput, EveryDayIgnoredField } from './EveryDayDriver';
import skuToHat from '../lib/skuToHat';
import log from '../lib/logger';

/** Build buy criteria from the schema, including items absent from our inventory. */
export default function everyDayBuyListings(bot: Bot): EveryDayBuyInput[] {
    return everyDayBuyListingEntries(bot).map(entry => entry.listing);
}

export function everyDayBuyListingEntries(bot: Bot): { sku: string; listing: EveryDayBuyInput }[] {
    const listings: { sku: string; listing: EveryDayBuyInput }[] = [];
    for (const [priceKey, entry] of Object.entries(bot.pricelist.getPrices)) {
        if (!entry.enabled || entry.id || entry.intent === 1 || !entry.buy) continue;
        // A negative buy price must not prevent valid orders from reaching everyday.tf.
        if (entry.buy.keys < 0 || entry.buy.metal < 0) continue;
        const capacity = bot.inventoryManager.amountCanTrade({ priceKey, tradeIntent: 'buying' });
        if (capacity <= 0) continue;
        if (
            bot.options.pricelist.filterCantAfford.enable &&
            !bot.inventoryManager.isCanAffordToBuy(entry.buy, bot.inventoryManager.getInventory)
        )
            continue;
        const item = SKU.fromString(entry.sku);
        // HAT Version Z cannot express a specific craft number.
        if (item.craftnumber) continue;
        const ignored: EveryDayIgnoredField[] = [
            'marketability',
            'killstreaker',
            'sheen',
            'strange_parts',
            'strange_filters',
            'spells'
        ];
        if (bot.options.normalize.painted.their && !item.paint) ignored.push('paint');
        if (bot.options.normalize.festivized.their && !item.festive) ignored.push('festivized');
        if (item.quality === 5 && !item.effect) ignored.push('unusual_effect');
        listings.push({
            sku: entry.sku,
            listing: {
                hat: skuToHat(entry.sku, bot.schema),
                ignored_fields: ignored,
                price: EveryDayDriver.toPrice(entry.buy),
                // Represent unlimited stock as a finite JSON quantity; leave finite widths to EveryDay.
                amount: capacity === Infinity ? 65535 : capacity
            }
        });
    }
    const groups = new Map<string, typeof listings>();
    for (const entry of listings) {
        const key = EveryDayDriver.buyKey(entry.listing);
        const group = groups.get(key) ?? [];
        group.push(entry);
        groups.set(key, group);
    }
    // Checkout must resolve criteria to exactly one SKU; never choose an arbitrary duplicate.
    return [...groups.values()].flatMap(group => {
        if (group.length === 1) return group;
        log.warn(`Skipping ambiguous everyday.tf buy criteria for SKUs: ${group.map(entry => entry.sku).join(', ')}`);
        return [];
    });
}
