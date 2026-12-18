import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as ReceiverService from "./ReceiverService.ts";
import type { ReceiverRulePatch } from "./types.ts";

const JsonUnknownSchema = Schema.fromJsonString(Schema.Unknown);
const decodeJsonUnknown = Schema.decodeEffect(JsonUnknownSchema);

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PATCH, OPTIONS",
  "access-control-allow-headers": "content-type, authorization",
} as const;

const jsonResponse = (status: number, body: unknown) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: CORS_HEADERS });

const optionsOk = Effect.succeed(HttpServerResponse.empty({ status: 204, headers: CORS_HEADERS }));

const readHeaders = (
  request: HttpServerRequest.HttpServerRequest,
): Readonly<Record<string, string | undefined>> => {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(request.headers)) {
    out[k.toLowerCase()] = typeof v === "string" ? v : undefined;
  }
  return out;
};

const isLoopbackRequest = (request: HttpServerRequest.HttpServerRequest): boolean => {
  const remote = request.remoteAddress;
  if (remote._tag !== "Some") return false;
  return (
    remote.value === "127.0.0.1" || remote.value === "::1" || remote.value === "::ffff:127.0.0.1"
  );
};

const handleLegacyPost = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const receiver = yield* ReceiverService.ReceiverService;
  const rawBody = yield* request.text;
  const res = yield* receiver.handleLegacyJob(
    rawBody,
    readHeaders(request),
    isLoopbackRequest(request),
  );
  return jsonResponse(res.status, res.body);
});

export const layer = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/healthz",
    Effect.gen(function* () {
      const receiver = yield* ReceiverService.ReceiverService;
      const body = yield* receiver.health();
      return jsonResponse(200, body);
    }),
  ),

  HttpRouter.add("POST", "/v1/jobs/triage", handleLegacyPost),
  HttpRouter.add("POST", "/v1/jobs/route", handleLegacyPost),
  HttpRouter.add("POST", "/v1/jobs/implement", handleLegacyPost),
  HttpRouter.add("POST", "/v1/jobs/review", handleLegacyPost),

  HttpRouter.add(
    "POST",
    "/v1/webhooks/linear",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const receiver = yield* ReceiverService.ReceiverService;
      const rawBody = yield* request.text;
      const res = yield* receiver.handleLinearWebhook(rawBody, readHeaders(request));
      return jsonResponse(res.status, res.body);
    }),
  ),

  HttpRouter.add(
    "POST",
    "/v1/webhooks/gitlab",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const receiver = yield* ReceiverService.ReceiverService;
      const rawBody = yield* request.text;
      const res = yield* receiver.handleGitLabWebhook(rawBody, readHeaders(request));
      return jsonResponse(res.status, res.body);
    }),
  ),

  HttpRouter.add(
    "GET",
    "/v1/oauth/linear/callback",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const url = new URL(request.url, "http://127.0.0.1");
      const code = url.searchParams.get("code") ?? "";
      const error = url.searchParams.get("error") ?? "";
      const body = error
        ? `Linear OAuth error: ${error}\n`
        : code
          ? `Linear OAuth authorized!\n\nCODE=${code}\n`
          : `No code parameter found in callback URL.\n`;
      return HttpServerResponse.text(body, { status: error ? 400 : 200 });
    }),
  ),

  HttpRouter.add("OPTIONS", "/v1/automations", optionsOk),
  HttpRouter.add("OPTIONS", "/v1/automations/:id", optionsOk),
  HttpRouter.add("OPTIONS", "/v1/automations/:id/run", optionsOk),
  HttpRouter.add("OPTIONS", "/v1/automations/reconcile", optionsOk),
  HttpRouter.add("OPTIONS", "/v1/handoff/submit", optionsOk),
  HttpRouter.add("OPTIONS", "/v1/handoff/confirm-split", optionsOk),
  HttpRouter.add("OPTIONS", "/v1/automations/delegates", optionsOk),

  HttpRouter.add(
    "GET",
    "/v1/automations/delegates",
    Effect.gen(function* () {
      const receiver = yield* ReceiverService.ReceiverService;
      const config = yield* receiver.getDelegatesConfig();
      return jsonResponse(200, { ok: true, config });
    }),
  ),

  HttpRouter.add(
    "PUT",
    "/v1/automations/delegates",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const receiver = yield* ReceiverService.ReceiverService;
      const rawBody = yield* request.text;
      const res = yield* receiver.updateDelegatesConfig(
        rawBody,
        readHeaders(request),
        isLoopbackRequest(request),
      );
      return jsonResponse(res.status, res.body);
    }),
  ),

  HttpRouter.add(
    "POST",
    "/v1/handoff/submit",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const receiver = yield* ReceiverService.ReceiverService;
      const rawBody = yield* request.text;
      const res = yield* receiver.handleHandoffSubmit(
        rawBody,
        readHeaders(request),
        isLoopbackRequest(request),
      );
      return jsonResponse(res.status, res.body);
    }),
  ),

  HttpRouter.add(
    "POST",
    "/v1/handoff/confirm-split",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const receiver = yield* ReceiverService.ReceiverService;
      const rawBody = yield* request.text;
      const res = yield* receiver.handleConfirmSplit(
        rawBody,
        readHeaders(request),
        isLoopbackRequest(request),
      );
      return jsonResponse(res.status, res.body);
    }),
  ),

  HttpRouter.add(
    "GET",
    "/v1/automations",
    Effect.gen(function* () {
      const receiver = yield* ReceiverService.ReceiverService;
      const data = yield* receiver.listAutomations();
      return jsonResponse(200, data);
    }),
  ),

  HttpRouter.add(
    "PATCH",
    "/v1/automations/:id",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      const id = params.id ?? "";
      const receiver = yield* ReceiverService.ReceiverService;
      const rawBody = yield* request.text;
      const parsedOpt = yield* decodeJsonUnknown(rawBody).pipe(Effect.option);
      if (Option.isNone(parsedOpt) || !parsedOpt.value || typeof parsedOpt.value !== "object") {
        return jsonResponse(400, { error: "invalid_json" });
      }
      const updated = yield* receiver.updateAutomation(id, parsedOpt.value as ReceiverRulePatch);
      if (!updated) {
        return jsonResponse(404, { error: "rule_not_found_or_disallowed_provider", id });
      }
      return jsonResponse(200, { ok: true, rule: updated });
    }),
  ),

  HttpRouter.add(
    "POST",
    "/v1/automations/:id/run",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      const id = params.id ?? "";
      const receiver = yield* ReceiverService.ReceiverService;
      const rawBody = yield* request.text;
      let input: { readonly issueKey?: string } = {};
      if (rawBody.trim().length > 0) {
        const parsedOpt = yield* decodeJsonUnknown(rawBody).pipe(Effect.option);
        if (Option.isNone(parsedOpt) || !parsedOpt.value || typeof parsedOpt.value !== "object") {
          return jsonResponse(400, { error: "invalid_json" });
        }
        input = parsedOpt.value as { readonly issueKey?: string };
      }
      const res = yield* receiver.triggerAutomation(id, input);
      return jsonResponse(res.status, res.body);
    }),
  ),

  HttpRouter.add(
    "POST",
    "/v1/automations/reconcile",
    Effect.gen(function* () {
      const receiver = yield* ReceiverService.ReceiverService;
      const result = yield* receiver.reconcileLinearOnce();
      return jsonResponse(200, { ok: true, ...result });
    }),
  ),
);
