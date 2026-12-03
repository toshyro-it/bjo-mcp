import { parseRevisionTag, projectLifecycle, projectRevision, updateTaskInputSchema } from "./revisions.js";
import { createTagInputSchema, createTaskInputSchema, deleteTagInputSchema, getTagInputSchema, getTaskClassificationInputSchema, getTaskInputSchema, listTagsInputSchema, listTasksInputSchema, makeOutput, projectClassificationMutation, projectClassificationRead, projectListResponse, projectResponse, projectTagCreate, projectTagDelete, projectTagRead, projectTagUpdate, projectTagsResponse, setTaskArchivedInputSchema, setTaskClassificationInputSchema, setTaskCompletionInputSchema, updateTagInputSchema, } from "./contracts.js";
export const REQUEST_BYTE_LIMIT = 65_536;
export const RESPONSE_BYTE_LIMIT = 262_144;
export const DEADLINE_MS = 15_000;
const clockDefault = {
    now: () => Date.now(),
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: handle => clearTimeout(handle),
};
/** Resolved defaults are always sent so the cursor hash covers one canonical query. */
function listQuery(input) {
    const params = new URLSearchParams();
    if (input.state !== undefined)
        params.set("state", input.state);
    if (input.dueFrom !== undefined)
        params.set("dueFrom", input.dueFrom);
    if (input.dueTo !== undefined)
        params.set("dueTo", input.dueTo);
    if (input.priority !== undefined)
        params.set("priority", String(input.priority));
    if (input.updatedSince !== undefined)
        params.set("updatedSince", input.updatedSince);
    params.set("includeArchived", String(input.includeArchived));
    params.set("limit", String(input.limit));
    if (input.cursor !== undefined)
        params.set("cursor", input.cursor);
    return params.toString();
}
/** Named rejection for one failed validation check; carries no wire data. */
class ResponseFailure extends Error {
    code;
    constructor(code) {
        super(code);
        this.code = code;
    }
}
function rejectResponse(code) { throw new ResponseFailure(code); }
export function parseRetryAfter(raw, now) {
    if (raw === null)
        return undefined;
    if (/^[0-9]+$/.test(raw)) {
        const seconds = Number(raw);
        return Number.isSafeInteger(seconds) ? seconds : undefined;
    }
    if (!/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), [0-9]{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/.test(raw))
        return undefined;
    const time = Date.parse(raw);
    if (!Number.isFinite(time) || new Date(time).toUTCString() !== raw)
        return undefined;
    const seconds = Math.max(0, Math.ceil((time - now) / 1000));
    return Number.isSafeInteger(seconds) ? seconds : undefined;
}
/** One request, fixed destination. No ambient fetch, retries, cookies, logging or reconciliation. */
export function createApiClient(config, dependencies) {
    const { origin, token, identityEncoding } = config; // Capture validated private values; caller mutation cannot redirect in-flight calls.
    const pathPrefix = config.pathPrefix ?? "";
    const request = dependencies.fetch;
    const clock = dependencies.clock ?? clockDefault;
    async function call(operation, raw, signal) {
        const list = operation === "LIST";
        const tags = operation === "TAGS";
        const classificationRead = operation === "CLASSIFICATION_GET";
        const classificationWrite = operation === "CLASSIFICATION_PUT";
        const completion = operation === "COMPLETION";
        const archived = operation === "ARCHIVED";
        const tagCreate = operation === "TAG_CREATE";
        const tagRead = operation === "TAG_GET";
        const tagUpdate = operation === "TAG_UPDATE";
        const tagDelete = operation === "TAG_DELETE";
        const tagOperation = tagCreate || tagRead || tagUpdate || tagDelete;
        const tagMutation = tagCreate || tagUpdate || tagDelete;
        const post = operation === "POST" || operation === "PATCH";
        const mutation = post || classificationWrite || completion || archived || tagMutation;
        const put = classificationWrite || completion || archived;
        const extended = operation === "REVISION" || operation === "PATCH";
        const notSent = mutation ? { submission: "not_sent" } : {};
        let keyed;
        let listing;
        let catalog;
        let classification;
        let completionBody;
        let archivedBody;
        let tagCreateBody;
        let tagKey;
        let tagUpdateBody;
        let tagDeleteBody;
        if (list) {
            const parsed = listTasksInputSchema.safeParse(raw);
            if (!parsed.success)
                return makeOutput("invalid_input");
            listing = parsed.data;
        }
        else if (tags) {
            const parsed = listTagsInputSchema.safeParse(raw);
            if (!parsed.success)
                return makeOutput("invalid_input");
            catalog = parsed.data;
        }
        else if (tagCreate) {
            const parsed = createTagInputSchema.safeParse(raw);
            if (!parsed.success)
                return makeOutput("invalid_input", notSent);
            tagCreateBody = parsed.data;
        }
        else if (tagRead) {
            const parsed = getTagInputSchema.safeParse(raw);
            if (!parsed.success)
                return makeOutput("invalid_input");
            tagKey = parsed.data;
        }
        else if (tagUpdate) {
            const parsed = updateTagInputSchema.safeParse(raw);
            if (!parsed.success)
                return makeOutput("invalid_input", notSent);
            tagUpdateBody = parsed.data;
        }
        else if (tagDelete) {
            const parsed = deleteTagInputSchema.safeParse(raw);
            if (!parsed.success)
                return makeOutput("invalid_input", notSent);
            tagDeleteBody = parsed.data;
        }
        else if (classificationRead) {
            const parsed = getTaskClassificationInputSchema.safeParse(raw);
            if (!parsed.success)
                return makeOutput("invalid_input");
            keyed = parsed.data;
        }
        else if (classificationWrite) {
            const parsed = setTaskClassificationInputSchema.safeParse(raw);
            if (!parsed.success)
                return makeOutput("invalid_input", notSent);
            classification = parsed.data;
            keyed = { source: parsed.data.source, externalId: parsed.data.externalId };
        }
        else if (completion) {
            const parsed = setTaskCompletionInputSchema.safeParse(raw);
            if (!parsed.success)
                return makeOutput("invalid_input", notSent);
            completionBody = parsed.data;
            keyed = { source: parsed.data.source, externalId: parsed.data.externalId };
        }
        else if (archived) {
            const parsed = setTaskArchivedInputSchema.safeParse(raw);
            if (!parsed.success)
                return makeOutput("invalid_input", notSent);
            archivedBody = parsed.data;
            keyed = { source: parsed.data.source, externalId: parsed.data.externalId };
        }
        else {
            const parsed = (operation === "PATCH" ? updateTaskInputSchema : operation === "POST" ? createTaskInputSchema : getTaskInputSchema).safeParse(raw);
            if (!parsed.success)
                return makeOutput("invalid_input", notSent);
            keyed = parsed.data;
        }
        const patch = operation === "PATCH" ? updateTaskInputSchema.parse(keyed) : undefined;
        const payload = operation === "POST" ? keyed : operation === "PATCH" ? patch.changes
            : classificationWrite ? { tagIds: classification.tagIds, primaryTagId: classification.primaryTagId }
                : completion ? { completed: completionBody.completed, completeChildren: completionBody.completeChildren,
                    completeParent: completionBody.completeParent }
                    : archived ? { archived: archivedBody.archived }
                        : tagCreate ? { tagId: tagCreateBody.tagId, name: tagCreateBody.name, color: tagCreateBody.color }
                            : tagUpdate ? { name: tagUpdateBody.name, color: tagUpdateBody.color }
                                : tagDelete ? { confirm: true } : undefined;
        const body = mutation ? JSON.stringify(payload) : undefined;
        if (body !== undefined && new TextEncoder().encode(body).byteLength > REQUEST_BYTE_LIMIT) {
            return makeOutput("payload_too_large", notSent);
        }
        if (signal.aborted)
            return makeOutput("cancelled", notSent);
        const tagPath = tagRead ? tagKey.tagId : tagUpdate ? tagUpdateBody.tagId : tagDelete ? tagDeleteBody.tagId : undefined;
        const route = tagCreate ? "/v1/integrations/tags"
            : tagPath !== undefined ? `/v1/integrations/tags/${encodeURIComponent(tagPath)}`
                : tags ? "/v1/integrations/tags"
                    : list ? "/v1/integrations/tasks/list"
                        : classificationRead || classificationWrite ? "/v1/integrations/tasks/classification"
                            : completion ? "/v1/integrations/tasks/completion"
                                : archived ? "/v1/integrations/tasks/archived"
                                    : operation === "REVISION" ? "/v1/integrations/tasks/revision" : "/v1/integrations/tasks";
        const url = new URL(`${pathPrefix}${route}`, origin);
        if (tags) {
            url.searchParams.set("limit", String(catalog.limit));
            if (catalog.cursor !== undefined)
                url.searchParams.set("cursor", catalog.cursor);
        }
        else if (list)
            url.search = listQuery(listing);
        else if (!tagOperation && operation !== "POST")
            url.search = new URLSearchParams({ source: keyed.source, externalId: keyed.externalId }).toString();
        const controller = new AbortController();
        let timedOut = false;
        let response;
        let observedStatus;
        let reader;
        let fullyRead = false;
        let sent = false;
        // One fixed code per failed check; never wire bytes, identity or token.
        let failure;
        const report = (code) => { failure ??= code; };
        const settle = (output, code) => {
            if (code !== undefined)
                report(code);
            if (output.outcome === "invalid_response" && failure !== undefined)
                dependencies.diagnose?.(failure);
            return output;
        };
        // Race both headers and EVERY read, even if injected transport ignores AbortSignal.
        let rejectInterrupted;
        const interrupted = new Promise((_, reject) => {
            rejectInterrupted = () => reject(new Error("request_interrupted"));
        });
        controller.signal.addEventListener("abort", rejectInterrupted, { once: true });
        const cancel = () => controller.abort(); // Never propagate signal.reason.
        signal.addEventListener("abort", cancel, { once: true });
        const timer = clock.setTimeout(() => { timedOut = true; controller.abort(); }, DEADLINE_MS);
        try {
            if (signal.aborted)
                controller.abort();
            if (controller.signal.aborted)
                await interrupted;
            sent = true;
            const pending = request(url, {
                method: tagCreate ? "POST" : tagRead ? "GET" : tagUpdate ? "PATCH" : tagDelete ? "DELETE"
                    : operation === "REVISION" || list || tags || classificationRead ? "GET"
                        : operation === "PATCH" || operation === "POST" || operation === "GET" ? operation : "PUT",
                redirect: "error", credentials: "omit", signal: controller.signal,
                headers: { Accept: "application/json", Authorization: `Bearer ${token}`,
                    ...(identityEncoding ? { "Accept-Encoding": "identity" } : {}),
                    ...(mutation ? { "Content-Type": "application/json" } : {}),
                    ...(patch ? { "If-Match": patch.expectedRevision }
                        : tagUpdate ? { "If-Match": tagUpdateBody.expectedRevision }
                            : tagDelete ? { "If-Match": tagDeleteBody.expectedRevision }
                                : put ? { "If-Match": classification?.expectedRevision ?? completionBody?.expectedRevision ?? archivedBody.expectedRevision } : {}) },
                ...(body !== undefined ? { body } : {}),
            }).then(received => {
                if (controller.signal.aborted) {
                    void received.body?.cancel().catch(() => undefined);
                    throw new Error("request_interrupted");
                }
                return received;
            });
            response = await Promise.race([pending, interrupted]);
            // Opaque/error Response has status 0, not an observed HTTP status. Do not
            // invent one or let the output validator throw raw diagnostics for it.
            if (!Number.isInteger(response.status) || response.status < 100 || response.status > 599)
                rejectResponse("bad_status");
            observedStatus = response.status;
            const mime = response.headers.get("content-type")?.split(";", 1)[0]?.trim();
            if (!mime || !/^application\/(?:[a-z0-9!#$&^_.+-]+\+)?json$/i.test(mime))
                rejectResponse("bad_mime");
            const length = response.headers.get("content-length");
            if (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > RESPONSE_BYTE_LIMIT))
                rejectResponse("too_large");
            const stream = response.body;
            if (!stream)
                rejectResponse("bad_envelope");
            reader = stream.getReader();
            const decoder = new TextDecoder("utf-8", { fatal: true });
            const decode = (chunk, streaming = false) => {
                try {
                    return decoder.decode(chunk, { stream: streaming });
                }
                catch {
                    return rejectResponse("bad_utf8");
                }
            };
            let bytes = 0;
            let text = "";
            while (true) {
                const chunk = await Promise.race([reader.read(), interrupted]);
                if (chunk.done) {
                    fullyRead = true;
                    break;
                }
                bytes += chunk.value.byteLength;
                if (bytes > RESPONSE_BYTE_LIMIT)
                    rejectResponse("too_large");
                text += decode(chunk.value, true);
            }
            text += decode();
            if (controller.signal.aborted)
                await interrupted;
            let wire;
            try {
                wire = JSON.parse(text);
            }
            catch {
                rejectResponse("bad_json");
            }
            if (tagCreate)
                return settle(projectTagCreate(response.status, wire, tagCreateBody, response.headers.get("etag"), response.status === 429 ? parseRetryAfter(response.headers.get("retry-after"), clock.now()) : undefined, report));
            if (tagRead)
                return settle(projectTagRead(response.status, wire, tagKey, response.headers.get("etag"), response.status === 429 ? parseRetryAfter(response.headers.get("retry-after"), clock.now()) : undefined, report));
            if (tagUpdate)
                return settle(projectTagUpdate(response.status, wire, tagUpdateBody, response.headers.get("etag"), response.status === 429 ? parseRetryAfter(response.headers.get("retry-after"), clock.now()) : undefined, report));
            if (tagDelete)
                return settle(projectTagDelete(response.status, wire, tagDeleteBody, response.headers.get("etag"), response.status === 429 ? parseRetryAfter(response.headers.get("retry-after"), clock.now()) : undefined, report));
            if (tags)
                return settle(projectTagsResponse(response.status, wire, catalog.limit, response.status === 429 ? parseRetryAfter(response.headers.get("retry-after"), clock.now()) : undefined, report));
            if (classificationRead)
                return settle(projectClassificationRead(response.status, wire, keyed, response.headers.get("etag"), response.status === 429 ? parseRetryAfter(response.headers.get("retry-after"), clock.now()) : undefined, report));
            if (classificationWrite)
                return settle(projectClassificationMutation(response.status, wire, keyed, response.headers.get("etag"), response.status === 429 ? parseRetryAfter(response.headers.get("retry-after"), clock.now()) : undefined, report));
            if (completion || archived)
                return settle(projectLifecycle(response.status, wire, keyed, response.headers.get("etag"), completion, response.status === 429 ? parseRetryAfter(response.headers.get("retry-after"), clock.now()) : undefined, report));
            if (list)
                return settle(projectListResponse(response.status, wire, listing.limit, response.status === 429 ? parseRetryAfter(response.headers.get("retry-after"), clock.now()) : undefined, report));
            if (extended && [200, 410, 412, 428].includes(response.status))
                return settle(projectRevision(response.status, wire, keyed, operation === "PATCH", response.headers.get("etag"), report));
            const output = projectResponse(post ? "POST" : "GET", response.status, wire, keyed, response.status === 429 ? parseRetryAfter(response.headers.get("retry-after"), clock.now()) : undefined, report);
            if (operation === "GET" && output.outcome === "current" && response.headers.has("etag")) {
                // The body carries no revision on a full read, so the tag is the value.
                // A weak tag from a compressing edge keeps the same opaque revision.
                const revision = parseRevisionTag(response.headers.get("etag"));
                const taskId = output.data?.availability === "available" ? output.data.taskId : undefined;
                if (revision === undefined)
                    return settle(makeOutput("invalid_response", { httpStatus: response.status }), "bad_revision_format");
                if (taskId === undefined || !revision.startsWith(`"task-v1-${taskId.replaceAll("-", "").toLowerCase()}-`))
                    return settle(makeOutput("invalid_response", { httpStatus: response.status }), "identity_mismatch");
                return { ...output, revision };
            }
            return settle(output);
        }
        catch (error) {
            const code = error instanceof ResponseFailure ? error.code : failure;
            if (code !== undefined)
                dependencies.diagnose?.(code);
            const outcome = controller.signal.aborted ? timedOut ? "timeout" : "cancelled"
                : response ? "invalid_response" : "transport_error";
            return makeOutput(outcome, {
                ...(observedStatus !== undefined ? { httpStatus: observedStatus } : {}),
                ...(mutation ? { submission: sent ? "unknown" : "not_sent" } : {}),
            });
        }
        finally {
            clock.clearTimeout(timer);
            signal.removeEventListener("abort", cancel);
            controller.signal.removeEventListener("abort", rejectInterrupted);
            // Cancel first, release immediately; an uncooperative source's cancel promise
            // must not keep a tool call hanging beyond its deadline.
            if (!fullyRead) {
                if (reader)
                    void reader.cancel().catch(() => undefined);
                else if (response?.body)
                    void response.body.cancel().catch(() => undefined);
            }
            reader?.releaseLock();
            controller.abort();
        }
    }
    return {
        createTask: (input, signal) => call("POST", input, signal),
        getTask: (input, signal) => call("GET", input, signal),
        listTasks: (input, signal) => call("LIST", input, signal),
        listTags: (input, signal) => call("TAGS", input, signal),
        getTaskClassification: (input, signal) => call("CLASSIFICATION_GET", input, signal),
        setTaskClassification: (input, signal) => call("CLASSIFICATION_PUT", input, signal),
        setTaskCompletion: (input, signal) => call("COMPLETION", input, signal),
        setTaskArchived: (input, signal) => call("ARCHIVED", input, signal),
        getTaskRevision: (input, signal) => call("REVISION", input, signal),
        updateTask: (input, signal) => call("PATCH", input, signal),
        createTag: (input, signal) => call("TAG_CREATE", input, signal),
        getTag: (input, signal) => call("TAG_GET", input, signal),
        updateTag: (input, signal) => call("TAG_UPDATE", input, signal),
        deleteTag: (input, signal) => call("TAG_DELETE", input, signal),
    };
}
