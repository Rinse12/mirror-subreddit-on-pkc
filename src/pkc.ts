import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { REMOVAL_FLAIRS } from "./content.js";
import PKC from "@pkcprotocol/pkc-js";
import type { MirrorConfig } from "./config.js";

export type PkcInstance = Awaited<ReturnType<typeof PKC>>;
export type BotSigner = Awaited<ReturnType<PkcInstance["createSigner"]>>;

const PUBLISH_TIMEOUT_MS = 5 * 60_000;
export const SORTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../sorts");
// The flair filter pages come from @pkcprotocol/flair-page-sort: its dist/ is copied under sortsDir on the node
export const FLAIR_SORT_DIST = path.join(
    path.dirname(createRequire(import.meta.url).resolve("@pkcprotocol/flair-page-sort/package.json")),
    "dist"
);
export const FLAIR_SORT_SUBDIR = "flair-page-sort";

// pkc-js's error once the RPC server went away under a running client (the node's bitsocial service restarted, the
// tunnel still up): the client never reconnects, so every call fails with it from then on
export const rpcLost = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "ERR_FAILED_TO_OPEN_CONNECTION_TO_RPC";

export async function createPkc(rpcUrl: string, onRpcLost: (error: unknown) => void = () => {}): Promise<PkcInstance> {
    // Every publication in flight listens for updates of the same community instance inside pkc-js; four at a time
    // (PUBLISH_CONCURRENCY) plus the label edits cross Node's default of 10 and fill the journal with warnings
    EventEmitter.defaultMaxListeners = 64;
    const pkc = await PKC({ pkcRpcClientsOptions: [rpcUrl] });
    // pkc-js has no default error listener; without one an unhandled 'error' would crash the process
    pkc.on("error", (error: unknown) => {
        console.error("pkc error:", error);
        if (rpcLost(error)) onRpcLost(error);
    });
    return pkc;
}

interface StoredSigner {
    type: "ed25519";
    privateKey: string;
}

export async function loadSigner(pkc: PkcInstance, file: string): Promise<BotSigner> {
    let stored: StoredSigner;
    try {
        stored = JSON.parse(await fs.readFile(file, "utf8"));
    } catch (error) {
        throw new Error(`Could not read ${file}. Run \`npm run create-signer\` first.`, { cause: error });
    }
    return pkc.createSigner({ type: stored.type, privateKey: stored.privateKey });
}

export async function createAndStoreSigner(pkc: PkcInstance, file: string): Promise<BotSigner> {
    const exists = await fs.stat(file).then(
        () => true,
        () => false
    );
    if (exists) throw new Error(`${file} already exists; move it away first if you really want to rotate the key`);
    const signer = await pkc.createSigner();
    await fs.mkdir(path.dirname(file), { recursive: true });
    const stored: StoredSigner = { type: "ed25519", privateKey: signer.privateKey! };
    await fs.writeFile(file, JSON.stringify(stored, null, 2), { mode: 0o600 });
    return signer;
}

// The community said no (challenge failed, invalid publication, over its size limit): retrying won't help
export class PublishRejected extends Error {}

interface Publication {
    on(event: string, listener: (...args: any[]) => void): unknown;
    publish(): Promise<void>;
    stop(): Promise<void>;
}

interface Verification {
    challengeSuccess: boolean;
    reason?: string;
    challengeErrors?: Record<string, string>;
    commentUpdate?: { cid?: string };
}

// Publishes and resolves once the community accepts it. The bot never answers challenges: the daemon exempts its
// key from every challenge, so being challenged means that exclude rule isn't in effect right now.
export function publishAndWait(publication: Publication, what: string, communityAddress: string): Promise<{ cid?: string }> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error, cid?: string) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            publication.stop().catch(() => {});
            if (error) reject(error);
            else resolve({ cid });
        };
        const timeout = setTimeout(() => finish(new Error(`publishing the ${what} timed out`)), PUBLISH_TIMEOUT_MS);
        // Being challenged means the exclude isn't in effect for this session: a plain error, so the item stays in
        // the queue and is tried again later (after a reconnect or a settings edit) instead of being marked failed
        publication.on("challenge", () =>
            finish(new Error(`${communityAddress} challenged the bot's ${what}; its key is missing from the challenge exclude`))
        );
        publication.on("challengeverification", (verification: Verification) => {
            if (verification.challengeSuccess) finish(undefined, verification.commentUpdate?.cid);
            else
                finish(
                    new PublishRejected(`${what} rejected: ${verification.reason ?? JSON.stringify(verification.challengeErrors ?? {})}`)
                );
        });
        publication.on("error", (error: Error) => finish(error));
        publication.publish().catch((error: Error) => finish(error));
    });
}

export interface NewComment {
    title?: string;
    content: string;
    link?: string;
    author?: { displayName: string };
    // Both set for a reply
    parentCid?: string;
    postCid?: string;
}

export async function publishComment(pkc: PkcInstance, signer: BotSigner, communityAddress: string, comment: NewComment): Promise<string> {
    const publication = await pkc.createComment({ communityAddress, signer, ...comment });
    const { cid } = await publishAndWait(publication as unknown as Publication, comment.parentCid ? "reply" : "post", communityAddress);
    if (!cid) throw new Error(`${communityAddress} accepted the comment but returned no cid`);
    return cid;
}

export async function publishEdit(pkc: PkcInstance, signer: BotSigner, communityAddress: string, commentCid: string, content: string) {
    const publication = await pkc.createCommentEdit({ communityAddress, signer, commentCid, content });
    await publishAndWait(publication as unknown as Publication, "edit", communityAddress);
}

export type Moderation = {
    flairs?: { text: string }[];
    author?: { flairs: { text: string }[] };
    reason?: string;
    [key: string]: unknown;
};

export async function publishModeration(
    pkc: PkcInstance,
    signer: BotSigner,
    communityAddress: string,
    commentCid: string,
    commentModeration: Moderation
) {
    const publication = await pkc.createCommentModeration({ communityAddress, signer, commentCid, commentModeration });
    await publishAndWait(publication as unknown as Publication, "moderation", communityAddress);
}

interface ChallengeSetting {
    exclude?: { publicKeys?: string[] }[];
    [key: string]: unknown;
}

export interface CommunityState {
    roles?: Record<string, { role: string }>;
    settings?: { challenges?: ChallengeSetting[]; pages?: unknown; [key: string]: unknown };
}

// One page of the flair filter (@pkcprotocol/flair-page-sort, listed once per page): the mirror's removal flairs, the wire
// key, order and layout per page, the data file for the flaired and best orders
const flairEntry = (sortsDir: string, sortDataFile: string, preloaded: boolean, sortName: string, page: Record<string, string>) => ({
    path: path.posix.join(sortsDir, FLAIR_SORT_SUBDIR, "index.js"),
    // pkc-js's own field, not an option: the package declares no such option, and pkc-js rejects undeclared ones
    sortName,
    options: { sortDataPath: sortDataFile, flairs: REMOVAL_FLAIRS.join(","), ...page },
    privateOptions: ["sortDataPath"],
    preloaded
});

const sortEntry = (sortsDir: string, file: string, sortDataFile: string, preloaded: boolean, extra: Record<string, string> = {}) => ({
    // A path on the machine running the community, which import()s it
    path: path.posix.join(sortsDir, file),
    options: { sortDataPath: sortDataFile, ...extra },
    privateOptions: ["sortDataPath"],
    preloaded
});

export type HotSort = MirrorConfig["hotSort"];
export type ReplySort = MirrorConfig["replySort"];
export type PublishMode = MirrorConfig["publish"];

// The page sorts of a mirror community (see README, Scores). Post sorts take the built-in names Seedit requests (`hot`
// preloaded, `new`, `active`), since a path file under a built-in name keeps the community's order on the client while a
// name nobody asks for is never shown. With hotSort "removed-only" the flaired filter is what `hot` serves, busiest
// threads first, Reddit's hot order moves to `mirrored-reddit-hot`, and `flaired` keeps the most-recently-removed order
// under its own name. The reply sorts keep their own names: a reply file published as `best` would be re-sorted by the
// client. With replySort "removed-only" the preloaded reply page is the flaired tree (the removed replies in place with
// the parents above them) and Reddit's best order moves off the preload.
export function pageSettings(
    sortDataFile: string,
    sortsDir = SORTS_DIR,
    hotSort: HotSort = "reddit-hot",
    replySort: ReplySort = "reddit-best"
) {
    const flaired = flairEntry(sortsDir, sortDataFile, false, "flaired", { order: "flaired" });
    const weight = { nativeWeight: "1" };
    return {
        posts: [
            ...(hotSort === "removed-only"
                ? [
                      flairEntry(sortsDir, sortDataFile, true, "hot", { order: "hot" }),
                      flaired,
                      sortEntry(sortsDir, "mirrored-reddit-hot.js", sortDataFile, false, weight)
                  ]
                : [sortEntry(sortsDir, "hot.js", sortDataFile, true, weight), flaired]),
            sortEntry(sortsDir, "new.js", sortDataFile, false),
            sortEntry(sortsDir, "removed-first.js", sortDataFile, false, { nativeWeight: "1" }),
            // pkc-js's own active: bumps on native replies, so Seedit's "active" tab isn't empty
            { name: "active" }
        ],
        replies: [
            ...(replySort === "removed-only"
                ? [flairEntry(sortsDir, sortDataFile, true, "flaired-tree", { layout: "tree", order: "best", ...weight })]
                : []),
            sortEntry(sortsDir, "mirrored-reddit-best.js", sortDataFile, replySort !== "removed-only", weight),
            flairEntry(sortsDir, sortDataFile, false, "flaired", { layout: "flat", order: "best", ...weight })
        ]
    };
}

// JSON with object keys sorted: the node hands settings back with its own key order
const canonicalJson = (value: unknown): string =>
    JSON.stringify(value, (_key, v) =>
        v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v
    );

// The roles and settings the community needs, built on what it has; null when nothing has to change. Settings are
// replaced wholesale on edit, and any settings.pages change regenerates every CommentUpdate, so this only returns
// an edit when something actually differs, and says what (`reasons`, for the log).
export function communityEdit(
    current: CommunityState,
    botAddress: string,
    sortDataFile: string,
    sortsDir = SORTS_DIR,
    hotSort: HotSort = "reddit-hot",
    replySort: ReplySort = "reddit-best"
): (CommunityState & { reasons: string[] }) | null {
    const roles = current.roles?.[botAddress] ? current.roles : { ...current.roles, [botAddress]: { role: "moderator" } };
    const challenges = (current.settings?.challenges ?? []).map((challenge) =>
        challenge.exclude?.some((rule) => Object.keys(rule).length === 1 && rule.publicKeys?.includes(botAddress))
            ? challenge
            : { ...challenge, exclude: [...(challenge.exclude ?? []), { publicKeys: [botAddress] }] }
    );
    const pages = pageSettings(sortDataFile, sortsDir, hotSort, replySort);
    const settings = { ...current.settings, challenges, pages };
    const reasons = [
        roles !== current.roles ? "roles" : null,
        canonicalJson(challenges) !== canonicalJson(current.settings?.challenges ?? []) ? "challenges" : null,
        canonicalJson(pages) !== canonicalJson(current.settings?.pages) ? "pages" : null
    ].filter((reason): reason is string => reason !== null);
    return reasons.length ? { roles, settings, reasons } : null;
}

// The addresses in the RPC server's list of hosted communities: plain strings on older pkc-js, `{ publicKey, name?,
// started }` entries since 0.0.129 (a community with a domain name is listed under its key as well)
export function hostedAddresses(communities: unknown): string[] {
    if (!Array.isArray(communities)) return [];
    return communities.flatMap((entry) => {
        if (typeof entry === "string") return [entry];
        const { publicKey, address, name } = (entry ?? {}) as { publicKey?: unknown; address?: unknown; name?: unknown };
        return [publicKey, address, name].filter((value): value is string => typeof value === "string");
    });
}

// Set when the daemon creates the community; an owner may change it afterwards, it is never overwritten
export const communityDescription = (subreddit: string, hotSort: HotSort, publish: PublishMode = "all") => {
    const front =
        hotSort === "removed-only"
            ? "The front page lists only posts that were removed or have a removed reply, busiest first"
            : "The front page is Reddit's hot order";
    return publish === "removed-only"
        ? `What Reddit removed from r/${subreddit}: only the removed posts and comments, with the posts and parent comments they sat under for context. ${front}.`
        : hotSort === "removed-only"
          ? `What Reddit removed from r/${subreddit}. ${front}; "new" has every post, and removed comments are flaired inside their threads.`
          : `Posts and comments from r/${subreddit}, mirrored from Reddit, with a note on everything Reddit removes.`;
};

// Waits for the RPC server's list of the communities it hosts
async function hostedCommunities(pkc: PkcInstance): Promise<string[]> {
    for (let i = 0; i < 50 && !pkc.communities?.length; i++) await new Promise((resolve) => setTimeout(resolve, 200));
    return hostedAddresses(pkc.communities);
}

// Opens the mirror's community on the node, creating it when it has none yet, brings its roles and settings in
// line, and starts it. Returns its address.
export async function ensureCommunity(
    pkc: PkcInstance,
    options: {
        address: string | null;
        subreddit: string;
        botAddress: string;
        sortsDir: string;
        sortDataFile: (address: string) => string;
        // Puts the sort data in place on the node, called before the settings are pointed at it
        deliverSortData: (address: string) => Promise<void>;
        hotSort: HotSort;
        replySort: ReplySort;
        publish: PublishMode;
    }
): Promise<string> {
    let community;
    if (options.address) {
        if (!(await hostedCommunities(pkc)).includes(options.address))
            throw new Error(`${options.address} is not hosted on the RPC node; remove communityAddress to have a new one created`);
        community = await pkc.createCommunity({ address: options.address });
    } else {
        const created = await pkc.createCommunity({
            title: `r/${options.subreddit} mirror`,
            description: communityDescription(options.subreddit, options.hotSort, options.publish)
        });
        console.log(`created community ${created.address} for r/${options.subreddit}`);
        // The instance returned by createCommunity doesn't have the settings the node filled in (its default
        // challenge among them) yet; open it again so the exclude is added to what the node actually runs
        community = await pkc.createCommunity({ address: created.address });
    }
    const local = community as unknown as CommunityState & {
        address: string;
        started?: boolean;
        edit(edit: CommunityState): Promise<void>;
        start(): Promise<void>;
    };
    // Sort file and challenge failures on the node surface here
    (community as unknown as { on(event: string, listener: (error: unknown) => void): void }).on("error", (error) =>
        console.error(`community ${local.address} error:`, error instanceof Error ? error.message : error)
    );
    // settings is replaced wholesale on edit: editing without having read it would wipe the challenges
    if (!local.settings) throw new Error(`${local.address} came back without its settings; is it hosted on this RPC node?`);
    const edit = communityEdit(
        local,
        options.botAddress,
        options.sortDataFile(local.address),
        options.sortsDir,
        options.hotSort,
        options.replySort
    );
    if (edit) {
        const { reasons, ...changes } = edit;
        // First, so the pages are never rebuilt from a file that isn't there yet: a failure here leaves the settings alone
        await options.deliverSortData(local.address);
        await local.edit(changes);
        console.log(`updated ${reasons.join(" and ")} of ${local.address}`);
    }
    if (!local.started) await local.start();
    return local.address;
}
