import { registerHooks } from "node:module";

const BLOCKED_NETWORK_MODULES = new Set([
  "net", "tls", "http", "https", "http2", "dgram", "dns", "dns/promises",
  "_http_client", "_http_agent", "_http_common", "_http_incoming", "_http_outgoing", "_http_server"
]);

function checkModule(specifier) {
  if (typeof specifier === "string" && BLOCKED_NETWORK_MODULES.has(specifier.replace(/^node:/u, ""))) {
    throw new Error("PARSER_NETWORK_MODULE_BLOCKED");
  }
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    checkModule(specifier);
    const resolved = nextResolve(specifier, context);
    checkModule(resolved.url);
    return resolved;
  }
});

const getBuiltinModule = process.getBuiltinModule.bind(process);
Object.defineProperty(process, "getBuiltinModule", {
  value(specifier) { checkModule(specifier); return getBuiltinModule(specifier); },
  writable: false, configurable: false
});

const denied = () => { throw new Error("PARSER_NETWORK_ACCESS_BLOCKED"); };
Object.defineProperty(globalThis, "fetch", { value: denied, writable: false, configurable: false });
if (Object.hasOwn(globalThis, "WebSocket")) {
  Object.defineProperty(globalThis, "WebSocket", { value: class BlockedWebSocket { constructor() { denied(); } }, writable: false, configurable: false });
}

export const PARSER_NETWORK_POLICY = Object.freeze({
  builtin_network_modules: "blocked",
  fetch: "blocked",
  websocket: "blocked",
  external_urls: "not_followed"
});
