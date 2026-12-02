/**
 * Cut listing details to at most `maxUnits` UTF-16 code units without splitting a surrogate pair.
 *
 * Bold text, ECP strings and most emoji take two code units per character. A plain
 * `substring` can end on the first half of such a pair, which leaves invalid UTF-16 text,
 * and backpack.tf then silently ignores the whole v2 batch the listing is in.
 */
export default function truncateDetails(details: string, maxUnits = 200): string {
    if (details.length <= maxUnits) {
        return details;
    }

    let cut = details.substring(0, maxUnits);
    // A high surrogate at the end means the pair was split; drop it.
    if (/[\uD800-\uDBFF]$/.test(cut)) {
        cut = cut.slice(0, -1);
    }
    return cut;
}
