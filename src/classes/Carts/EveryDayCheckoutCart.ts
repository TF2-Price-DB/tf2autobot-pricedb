import SteamID from 'steamid';
import UserCart from './UserCart';
import type Bot from '../Bot';
import EveryDayDriver, { EveryDayPrice } from '../EveryDayDriver';
import everyDaySellAssets from '../everyDaySellAssets';
import Currencies from '../../lib/currencies';

/** A normal user cart that must deliver every requested asset at its advertised price. */
export default class EveryDayCheckoutCart extends UserCart {
    private readonly prices = new Map<string, EveryDayPrice>();

    private readonly auctionPrices = new Map<string, Currencies>();

    constructor(
        partner: SteamID,
        token: string,
        bot: Bot,
        private readonly driver: EveryDayDriver,
        private readonly assetIds: string[]
    ) {
        super(partner, token, bot, bot.craftWeapons, bot.uncraftWeapons);
        for (const assetId of assetIds) this.addOurItem(assetId);
    }

    async constructOffer(): Promise<string> {
        this.validateAvailability();
        this.prices.clear();
        this.auctionPrices.clear();
        const listings = await this.driver.getCheckoutListings(this.assetIds);
        for (const assetId of this.assetIds) {
            const listing = listings.find(candidate => candidate.asset_id === assetId);
            if (!listing) throw new Error('EveryDay checkout listing is no longer available');
            this.prices.set(assetId, { ...listing.price });
            if (listing.auction) {
                this.auctionPrices.set(
                    assetId,
                    new Currencies({
                        keys: listing.price.keys,
                        metal: Currencies.toRefined(listing.price.half_scrap / 2)
                    })
                );
            }
        }
        this.validatePrices(this.validateAvailability());
        const altered = await super.constructOffer();
        if (altered) throw new Error('EveryDay checkout cannot fulfill the requested quantity');
        this.validatePrices(this.validateAvailability());
        for (const assetId of this.assetIds) {
            if (!this.offer?.itemsToGive.some(item => item.assetid === assetId)) {
                throw new Error('EveryDay checkout is missing a requested asset');
            }
        }
        this.offer.data('everyDayCheckout', true);
        return altered;
    }

    protected getSellPrice(priceKey: string, price: Currencies): Currencies {
        return this.auctionPrices.get(priceKey) ?? price;
    }

    protected get allowsFreeOffer(): boolean {
        return (
            this.offer.itemsToGive.length === this.assetIds.length &&
            this.offer.itemsToGive.every(item => {
                const price = this.auctionPrices.get(item.assetid);
                return price?.keys === 0 && price.metal === 0;
            })
        );
    }

    protected async preSendOffer(): Promise<void> {
        await super.preSendOffer();
        // Recheck after inventory, reputation, and escrow requests have had time to finish.
        this.validatePrices(this.validateAvailability());
        if (this.offer.itemsToGive.some(item => this.bot.trades.isInTrade(item.assetid))) {
            throw new Error('EveryDay checkout items are already reserved');
        }
    }

    private validateAvailability(): Map<string, Currencies> {
        if (!this.bot.isReady || this.bot.isHalted || this.bot.botManager.isStopping) {
            throw new Error('EveryDay checkout is unavailable while the bot is stopped');
        }
        if (this.bot.trades.getActiveOffer(this.partner)) {
            throw new Error('EveryDay checkout buyer already has an active offer');
        }
        const eligible = new Map(everyDaySellAssets(this.bot, true).map(asset => [asset.assetId, asset.currencies]));
        for (const assetId of this.assetIds) {
            const currencies = eligible.get(assetId);
            if (!currencies || this.bot.trades.isInTrade(assetId)) {
                throw new Error('EveryDay checkout asset is no longer sellable');
            }
        }
        return eligible;
    }

    private validatePrices(eligible: Map<string, Currencies>): void {
        for (const assetId of this.assetIds) {
            const price = this.prices.get(assetId);
            if (!price) throw new Error('EveryDay checkout advertised price is missing');
            if (this.auctionPrices.has(assetId)) continue;
            const current = EveryDayDriver.toPrice(eligible.get(assetId));
            if (current.keys !== price.keys || current.half_scrap !== price.half_scrap) {
                throw new Error('EveryDay checkout price has changed');
            }
        }
    }
}
