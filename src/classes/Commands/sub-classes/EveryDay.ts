import SteamID from 'steamid';
import SKU from '@tf2autobot/tf2-sku';
import type Bot from '../../Bot';
import CommandParser from '../../CommandParser';
import type { EveryDayAuctionListing, EveryDayPrice } from '../../EveryDayDriver';
import everyDaySellAssets, { compareAssetIds } from '../../everyDaySellAssets';
import Currencies from '../../../lib/currencies';
import testPriceKey from '../../../lib/tools/testPriceKey';

export type EveryDayAuctionCommand = 'edylist' | 'edyadd' | 'edydel';

const PAGE_SIZE = 5;
const SELECTOR = '(assetid|sku|name)=<item>';

function auctionPrice(input: unknown): EveryDayPrice {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new Error('Provide an auction price using keys, metal, or both.');
    }
    const { keys = 0, metal, scrap } = input as { keys?: unknown; metal?: unknown; scrap?: unknown };
    if (typeof keys !== 'number' || !Number.isInteger(keys) || keys < 0 || keys > 65535) {
        throw new Error('Auction keys must be a non-negative whole number up to 65535.');
    }
    if (metal !== undefined && scrap !== undefined)
        throw new Error('Use either metal or scrap for each auction price.');
    if (metal !== undefined && (typeof metal !== 'number' || !Number.isFinite(metal) || metal < 0)) {
        throw new Error('Auction metal must be a non-negative amount in refined.');
    }
    const wholeScrap = typeof metal === 'number' ? Math.floor(Currencies.toScrap(metal)) : scrap ?? 0;
    if (typeof wholeScrap !== 'number' || !Number.isInteger(wholeScrap) || wholeScrap < 0 || wholeScrap > 32767) {
        throw new Error('Auction scrap must be a non-negative whole number up to 32767.');
    }
    return { keys, half_scrap: wholeScrap * 2 };
}

export default class EveryDayCommands {
    constructor(private readonly bot: Bot) {}

    link(steamID: SteamID): void {
        this.bot.sendMessage(
            steamID,
            `EveryDay inventory: https://everyday.tf/inventory/${this.bot.client.steamID.getSteamID64()}`
        );
    }

    async auction(steamID: SteamID, command: EveryDayAuctionCommand, args: string, prefix: string): Promise<void> {
        try {
            const params = CommandParser.parseParams(args, ['assetid', 'name']);
            const selectors = [params.assetid, params.sku, params.name].filter(value => value !== undefined);
            if (
                selectors.length > 1 ||
                (command !== 'edylist' && selectors.length === 0) ||
                (args && !Object.keys(params).length)
            ) {
                throw new Error(this.usage(command, prefix));
            }

            const inventory = this.bot.inventoryManager.getInventory;
            let assetIds: Set<string> | undefined;
            if (typeof params.assetid === 'string') {
                const assetId = params.assetid.trim();
                if (!/^[1-9]\d*$/.test(assetId)) throw new Error('Enter a valid Steam asset ID.');
                assetIds = new Set([assetId]);
            } else if (selectors.length) {
                const sku =
                    typeof params.name === 'string'
                        ? this.bot.schema.getSkuFromName(params.name.trim())
                        : typeof params.sku === 'string'
                        ? params.sku.trim()
                        : '';
                if (!sku?.includes(';') || !testPriceKey(sku)) throw new Error('Item name or SKU was not recognized.');
                assetIds = new Set(inventory.findBySKU(sku, true));
            }

            const duration: unknown = params.hours;
            const keys: unknown = params.keys;
            const scrap: unknown = params.scrap;
            if (
                command === 'edyadd' &&
                (typeof duration !== 'number' ||
                    !Number.isFinite(duration) ||
                    duration <= 0 ||
                    duration > 168 ||
                    (params.end === undefined && keys === undefined && scrap === undefined))
            ) {
                throw new Error(this.usage(command, prefix));
            }
            const endPrice = command === 'edyadd' ? auctionPrice(params.end ?? { keys, scrap }) : undefined;
            const startPrice =
                command === 'edyadd' && params.start !== undefined ? auctionPrice(params.start) : undefined;

            const listings = await this.bot.listings.getEveryDayAuctionListings();
            const matching = listings.filter(listing => !assetIds || assetIds.has(listing.asset_id));

            if (command === 'edylist') {
                this.showAuctions(steamID, matching, params.page ?? 1, prefix);
                return;
            }

            const available =
                command === 'edyadd'
                    ? new Set(everyDaySellAssets(this.bot, true).map(asset => asset.assetId))
                    : undefined;
            const candidates = matching.filter(listing =>
                available ? !listing.auction && available.has(listing.asset_id) : !!listing.auction
            );
            if (!candidates.length) {
                throw new Error(
                    command === 'edyadd' ? 'No eligible EveryDay sell listing found.' : 'No active auction found.'
                );
            }
            const [assetId] = candidates.map(listing => listing.asset_id).sort(compareAssetIds);

            if (command === 'edydel') {
                const removed = await this.bot.listings.cancelEveryDayAuction(assetId);
                this.bot.sendMessage(
                    steamID,
                    removed ? `Cancelled auction for asset ${assetId}.` : 'No active auction found.'
                );
                return;
            }

            const endAt = new Date(Math.floor((Date.now() + Number(duration) * 3600000) / 1000) * 1000);
            await this.bot.listings.createEveryDayAuction(assetId, endAt, endPrice, startPrice);
            this.bot.sendMessage(steamID, `Created EveryDay auction for asset ${assetId}.`);
        } catch (err) {
            this.bot.sendMessage(steamID, err instanceof Error ? err.message : 'EveryDay auction request failed.');
        }
    }

    private showAuctions(steamID: SteamID, listings: EveryDayAuctionListing[], page: unknown, prefix: string): void {
        if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1) {
            throw new Error(this.usage('edylist', prefix));
        }
        const active = listings.filter(listing => listing.auction);
        if (!active.length) {
            this.bot.sendMessage(steamID, 'No active EveryDay auctions match.');
            return;
        }
        const pages = Math.ceil(active.length / PAGE_SIZE);
        if (page > pages) throw new Error(`There are only ${pages} auction pages.`);
        const inventory = this.bot.inventoryManager.getInventory;
        const rows = active.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(listing => {
            const sku = inventory.findByAssetid(listing.asset_id);
            const name = sku ? this.bot.schema.getName(SKU.fromString(sku), false) : listing.hat ?? 'Item';
            const { keys, half_scrap: halfScrap }: EveryDayPrice = listing.auction.price;
            return `- ${name.slice(0, 100)} | assetid=${listing.asset_id} | ${keys} keys + ${
                halfScrap / 2
            } scrap | ends ${listing.auction.end_at}`;
        });
        this.bot.sendMessage(steamID, `EveryDay auctions (${page}/${pages})\n${rows.join('\n')}`);
    }

    private usage(command: EveryDayAuctionCommand, prefix: string): string {
        if (command === 'edylist') return `Usage: ${prefix}edylist [${SELECTOR}][&page=<number>]`;
        if (command === 'edydel') return `Usage: ${prefix}edydel ${SELECTOR}`;
        return `Usage: ${prefix}edyadd ${SELECTOR}&hours=<duration>&end.keys=<keys>[&end.metal=<ref>][&start.keys=<keys>&start.metal=<ref>]`;
    }
}
