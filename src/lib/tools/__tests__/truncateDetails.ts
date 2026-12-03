import EasyCopyPaste from 'easycopypaste';
import truncateDetails from '../truncateDetails';

const endsInHighSurrogate = (s: string): boolean => /[\uD800-\uDBFF]$/.test(s);

describe('truncateDetails', () => {
    it('returns text of 200 units or fewer unchanged', () => {
        const exact = 'a'.repeat(200);
        expect(truncateDetails(exact)).toBe(exact);
        expect(truncateDetails('short 📦')).toBe('short 📦');
        expect(truncateDetails('')).toBe('');
    });

    it('cuts plain ASCII to exactly 200 units', () => {
        const result = truncateDetails('a'.repeat(250));
        expect(result).toHaveLength(200);
        expect(result).toBe('a'.repeat(200));
    });

    it('drops a split surrogate pair when unit 200 is its first half', () => {
        const result = truncateDetails('a'.repeat(199) + '📦' + 'b');
        expect(result).toHaveLength(199);
        expect(result).toBe('a'.repeat(199));
        expect(endsInHighSurrogate(result)).toBe(false);
    });

    it('keeps a surrogate pair that ends exactly at unit 200', () => {
        const result = truncateDetails('a'.repeat(198) + '📦' + 'b');
        expect(result).toHaveLength(200);
        expect(result.endsWith('📦')).toBe(true);
    });

    it('respects a custom limit', () => {
        expect(truncateDetails('ab📦c', 3)).toBe('ab');
        expect(truncateDetails('ab📦c', 4)).toBe('ab📦');
    });

    it('never ends a long Unusualifier listing in a lone high surrogate', () => {
        const ecp = new (EasyCopyPaste as unknown as new () => {
            useBoldChars: boolean;
            toEcpStr: (name: string, key: string) => string;
        })();
        ecp.useBoldChars = true;

        const name = 'Non-Craftable Unusual Taunt: The Fubar Fanfare Unusualifier';
        const ecpString = ecp.toEcpStr(name, 'buy');
        const template =
            '💬 Buying %name% for %price%! 📦 Stock %current_stock%/%max_stock%. ' +
            'Send an offer or type %ecp_item% to trade me 💬📦';

        let sawSplit = false;
        let sawNoSplit = false;

        for (let keys = 0; keys < 40; keys++) {
            for (const metal of ['', ', 1 ref', ', 1.11 ref', ', 33.66 ref']) {
                const price = `${keys} key${keys === 1 ? '' : 's'}${metal}`;
                const details = template
                    .replace(/%name%/g, name)
                    .replace(/%price%/g, price)
                    .replace(/%current_stock%/g, '0')
                    .replace(/%max_stock%/g, '1')
                    .replace(/%ecp_item%/g, ecpString);

                expect(details.length).toBeGreaterThan(200);

                if (endsInHighSurrogate(details.substring(0, 200))) {
                    sawSplit = true;
                } else {
                    sawNoSplit = true;
                }

                const result = truncateDetails(details);
                expect(result.length).toBeLessThanOrEqual(200);
                expect(result.length).toBeGreaterThanOrEqual(199);
                expect(endsInHighSurrogate(result)).toBe(false);
                expect(details.startsWith(result)).toBe(true);
            }
        }

        // Both parities must have been exercised for the test to mean anything.
        expect(sawSplit).toBe(true);
        expect(sawNoSplit).toBe(true);
    });
});
