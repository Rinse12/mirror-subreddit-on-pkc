// Shared by the page sort files. The mirror daemon writes data/sort-data/<communityAddress>.jsonl, a log with one
// ["<cid>", { "score": number|null, "createdUtc": number, "status": "up"|"removed"|..., "removedBy": string|null,
//   "flairedAt": number|null }] per line (flairedAt: when the daemon first saw the item gone, for the flaired order).
// @pkcprotocol/flair-page-sort reads it, for its own pages and for these sorts: one copy in memory per file, kept up to
// date outside score(), which is sync and gets no database. The package is imported from the copy of its dist/ beside
// this file (scripts/copy-flair-sort.js, and the daemon on the node), the one its pages are loaded from.
// Plain JS because the community node import()s these files directly.
import { NATIVE_WEIGHT_OPTION, nativeVotes, nativeWeightOf, SORT_DATA_PATH_OPTION, sortData } from "./flair-page-sort/index.js";

export { NATIVE_WEIGHT_OPTION, nativeVotes, nativeWeightOf, SORT_DATA_PATH_OPTION, sortData };

export const optionInputs = [
    {
        option: SORT_DATA_PATH_OPTION,
        label: "Sort data file",
        description: "Path of the JSON file the mirror daemon writes for this community"
    },
    {
        option: NATIVE_WEIGHT_OPTION,
        label: "Native vote weight",
        description: "How much one Bitsocial vote counts against one Reddit vote (a number, default 1)",
        placeholder: "1"
    }
];

export function validatePageSortSettings({ pageSortSettings }) {
    if (!pageSortSettings.options?.[SORT_DATA_PATH_OPTION]) throw new Error(`${SORT_DATA_PATH_OPTION} must be set`);
    const weight = pageSortSettings.options?.[NATIVE_WEIGHT_OPTION];
    if (weight !== undefined && !Number.isFinite(Number(weight)))
        throw new Error(`${NATIVE_WEIGHT_OPTION} must be a number, got "${weight}"`);
}

// Reddit's hot: log10 of the score's size, signed, plus 1 per 12.5 h since Reddit's epoch
export function redditHot(score, createdUtc) {
    const order = Math.log10(Math.max(Math.abs(score), 1));
    const sign = score > 0 ? 1 : score < 0 ? -1 : 0;
    return sign * order + (createdUtc - 1134028003) / 45000;
}

/**
 * What a sort knows about one comment: Reddit's data for mirrored ones, the native timestamp for the rest
 * @returns {import("../src/sort-data.js").SortDataEntry | undefined}
 */
export function entryOf(map, commentUpdate) {
    return commentUpdate?.cid ? map.get(commentUpdate.cid) : undefined;
}
