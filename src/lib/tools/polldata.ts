import SteamTradeOfferManager from '@tf2autobot/tradeoffer-manager';
import fs from 'fs';
import path from 'path';

export default function loadPollData(dir: string) {
    let polldata: SteamTradeOfferManager.PollData;

    fs.readdirSync(dir, { withFileTypes: true })
        // Keep migrated history, but skip atomic-write snapshots, backups and other services' data.
        .filter(entry => entry.isFile() && /^polldata\d*\.json(?:\.migrated)?$/.test(entry.name))
        .map(({ name }) => {
            return {
                name: name,
                mtime: fs.statSync(path.join(dir, name)).mtimeMs
            };
        })
        .sort((a, b) => a.mtime - b.mtime)
        .forEach(e => {
            const data = JSON.parse(
                fs.readFileSync(path.join(dir, e.name), { encoding: 'utf8' })
            ) as SteamTradeOfferManager.PollData;

            if (polldata === undefined) {
                polldata = data;
            } else {
                // Keep offersSince from the oldest file and let newer records replace older ones.
                // Merge into the owned dictionaries instead of copying the full history per file.
                Object.assign((polldata.sent ??= {}), data.sent);
                Object.assign((polldata.received ??= {}), data.received);
                Object.assign((polldata.timestamps ??= {}), data.timestamps);
                Object.assign((polldata.offerData ??= {}), data.offerData);
            }
        });

    return polldata;
}

export function deletePollData(dir: string): void {
    fs.readdirSync(dir)
        .filter(name => name.includes('polldata'))
        .forEach(name => {
            fs.unlinkSync(dir + name);
        });
}
