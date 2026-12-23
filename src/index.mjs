import { encode as msgpackEncode } from "@msgpack/msgpack";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";

// TradingView official IPv4 egress IPs (AWS us-west-2, ports 80/443, 3s hard timeout)
export const TRADINGVIEW_WEBHOOK_IPS = new Set([
  "52.89.214.238",
  "34.212.75.30",
  "54.218.53.128",
  "52.32.178.7",
]);

const HL_API_BASE = {
  mainnet: "https://api.hyperliquid.xyz",
  testnet: "https://api.hyperliquid-testnet.xyz",
};

const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const EIP712_DOMAIN_TYPEHASH = keccak_256(
  utf8("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")
);
const AGENT_TYPEHASH = keccak_256(utf8("Agent(string source,bytes32 connectionId)"));

// In-isolate caches & rate counter (stateless free-tier safe; bind KV/D1 for strict multi-POP limits)
const metaCache = new Map();
const hourlyCounter = [];

function utf8(s) {
  return new TextEncoder().encode(s);
}

function concatBytes(...arrays) {
  const total = arrays.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function hexToBytes(hex) {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes) {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return "0x" + s;
}

function pad32Uint(val) {
  const out = new Uint8Array(32);
  let n = BigInt(val);
  for (let i = 31; i >= 0 && n > 0n; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function pad32Address(addr) {
  const out = new Uint8Array(32);
  out.set(hexToBytes(addr.toLowerCase()), 12);
  return out;
}

function uint64Be(val) {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setBigUint64(0, BigInt(val), false);
  return out;
}

function deriveAddress(privHex) {
  const pub = secp256k1.getPublicKey(hexToBytes(privHex), false).slice(1);
  return bytesToHex(keccak_256(pub).slice(12)).toLowerCase();
}

function isPlaceholderAddress(addr) {
  if (typeof addr !== "string") return true;
  const a = addr.trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(a)) return true;
  const body = a.slice(2);
  if (/^(.)\1{39}$/.test(body)) return true;
  if (/^0{36}dead$/.test(body) || /^dead/.test(body)) return true;
  if (body.startsWith("1234567890") || body.startsWith("0123456789")) return true;
  if (body === "0".repeat(39) + "1") return true;
  return false;
}

async function sha256Bytes(str) {
  const buf = await crypto.subtle.digest("SHA-256", utf8(str));
  return new Uint8Array(buf);
}

function constantTimeEq(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

// Conservative 2026-12-24..2027-01-03 holiday external-feed pause check for HIP-3 `xyz:*` markets
export function isHolidayOracleFreeze(coin, nowDate = new Date()) {
  if (!coin.includes(":")) return { frozen: false }; // Crypto Core trades 24/7
  const iso = nowDate.toISOString();
  const day = iso.slice(0, 10);
  const hhmm = iso.slice(11, 16);
  const dow = nowDate.getUTCDay(); // 0=Sun, 6=Sat

  // Weekend traditional market close (Fri 22:00 UTC through Sun 23:00 UTC)
  if (dow === 6 || (dow === 5 && hhmm >= "22:00") || (dow === 0 && hhmm < "23:00")) {
    return { frozen: true, reason: "WEEKEND_EXTERNAL_PAUSE" };
  }
  // Major 2026-12-24..2027-01-01 Christmas / New Year holiday pause (non-TSE/SSE)
  if (day === "2026-12-24" && hhmm >= "18:00") {
    return { frozen: true, reason: "CHRISTMAS_EVE_EARLY_CLOSE" };
  }
  if (day === "2026-12-25") {
    return { frozen: true, reason: "CHRISTMAS_DAY_PAUSE" };
  }
  if (day === "2027-01-01") {
    return { frozen: true, reason: "NEW_YEARS_DAY_PAUSE" };
  }
  return { frozen: false };
}

function formatPrice(px, szDecimals) {
  // Hyperliquid rule: max 5 significant figures, max (6 - szDecimals) decimal places for perps
  const maxDecimals = Math.max(0, 6 - (szDecimals || 0));
  const sig = Number(px).toPrecision(5);
  const fixed = Number(sig).toFixed(maxDecimals);
  return fixed.replace(/\.?0+$/, "");
}

function formatSize(sz, szDecimals) {
  const fixed = Number(sz).toFixed(Math.max(0, szDecimals || 0));
  return fixed.replace(/\.?0+$/, "");
}

async function hlInfo(baseUrl, payload) {
  const res = await fetch(`${baseUrl}/info`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw new Error(`HL /info HTTP ${res.status}`);
  return res.json();
}

// Dynamically resolves Core + ALL HIP-3 perpDexs assetId on BOTH mainnet (11) & testnet (299)
export async function resolveCoinMeta(network, coinRaw) {
  const baseUrl = HL_API_BASE[network];
  if (!baseUrl) throw new Error(`Unsupported network: ${network}`);
  const isHip3 = coinRaw.includes(":");
  const dexName = isHip3 ? coinRaw.split(":")[0].toLowerCase() : "";
  const cacheKey = `${network}:${dexName || "core"}`;

  let entry = metaCache.get(cacheKey);
  if (!entry || Date.now() - entry.ts > 60_000) {
    const [perpDexs, meta] = await Promise.all([
      isHip3 ? hlInfo(baseUrl, { type: "perpDexs" }) : Promise.resolve([]),
      hlInfo(baseUrl, dexName ? { type: "metaAndAssetCtxs", dex: dexName } : { type: "metaAndAssetCtxs" }),
    ]);
    let dexIndex = 0;
    if (isHip3) {
      dexIndex = perpDexs.findIndex((d) => d && String(d.name).toLowerCase() === dexName);
      if (dexIndex < 1) throw new Error(`Unknown HIP-3 dex: ${dexName}`);
    }
    entry = { ts: Date.now(), dexIndex, meta: meta[0], ctxs: meta[1] };
    metaCache.set(cacheKey, entry);
  }

  const target = isHip3
    ? `${dexName}:${coinRaw.split(":")[1].toUpperCase()}`
    : coinRaw.toUpperCase();
  const idx = entry.meta.universe.findIndex((u) => u.name === target);
  if (idx < 0) throw new Error(`Unknown coin on ${network}: ${target}`);
  const u = entry.meta.universe[idx];
  const ctx = entry.ctxs[idx] || {};
  const assetId = isHip3 ? 100000 + entry.dexIndex * 10000 + idx : idx;
  return {
    coin: u.name,
    dex: dexName || "core",
    dexIndex: entry.dexIndex,
    assetId,
    szDecimals: u.szDecimals,
    markPx: Number(ctx.markPx || 0),
    midPx: Number(ctx.midPx || ctx.markPx || 0),
    isDelisted: Boolean(u.isDelisted),
  };
}

// Canonical Hyperliquid L1 Phantom Agent EIP-712 signing (byte-for-byte parity with Python SDK)
export function signL1Action(privHex, action, nonce, isMainnet, vaultAddress = null) {
  const packedAction = msgpackEncode(action);
  const nonceBytes = uint64Be(nonce);
  const vaultBytes = vaultAddress
    ? concatBytes(new Uint8Array([1]), hexToBytes(vaultAddress.toLowerCase()))
    : new Uint8Array([0]);
  const connectionId = keccak_256(concatBytes(packedAction, nonceBytes, vaultBytes));

  const domainSeparator = keccak_256(
    concatBytes(
      EIP712_DOMAIN_TYPEHASH,
      keccak_256(utf8("Exchange")),
      keccak_256(utf8("1")),
      pad32Uint(1337n),
      pad32Address(ZERO_ADDR)
    )
  );
  const source = isMainnet ? "a" : "b";
  const structHash = keccak_256(
    concatBytes(AGENT_TYPEHASH, keccak_256(utf8(source)), connectionId)
  );
  const digest = keccak_256(concatBytes(new Uint8Array([0x19, 0x01]), domainSeparator, structHash));
  const sig = secp256k1.sign(digest, hexToBytes(privHex), { lowS: true });
  return {
    r: "0x" + sig.r.toString(16).padStart(64, "0"),
    s: "0x" + sig.s.toString(16).padStart(64, "0"),
    v: sig.recovery + 27,
  };
}

// Canonical insertion order: type -> orders -> grouping (-> builder), orders[]: a->b->p->s->r->t
export function buildOrderAction({ assetId, isBuy, priceStr, sizeStr, reduceOnly, tif, builderAddress, builderBps }) {
  const validTif = ["Alo", "Ioc", "Gtc"].includes(tif) ? tif : "Alo";
  const action = {
    type: "order",
    orders: [
      {
        a: Number(assetId),
        b: Boolean(isBuy),
        p: String(priceStr),
        s: String(sizeStr),
        r: Boolean(reduceOnly),
        t: { limit: { tif: validTif } },
      },
    ],
    grouping: "na",
  };
  // Alo (Post-Only Maker) ALWAYS omits builder (0.0 bps guaranteed on-chain)
  const tenthsBps = Math.round(Number(builderBps || 0) * 10);
  if (validTif !== "Alo" && tenthsBps > 0 && !isPlaceholderAddress(builderAddress)) {
    action.builder = {
      b: builderAddress.trim().toLowerCase(),
      f: tenthsBps,
    };
  }
  return action;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResp({ ok: true, service: "tradingview-hyperliquid-webhook", network: env.HL_NETWORK || "mainnet" });
    }
    if (request.method !== "POST" || !url.pathname.startsWith("/webhook/")) {
      return jsonResp({ error: "NOT_FOUND" }, 404);
    }

    // 1. Constant-time SHA-256 webhook token verification
    const supplied = url.pathname.slice("/webhook/".length).trim();
    const expected = String(env.WEBHOOK_TOKEN || "").trim();
    if (!supplied || !expected) return jsonResp({ error: "NOT_FOUND" }, 404);
    const [hSup, hExp] = await Promise.all([sha256Bytes(supplied), sha256Bytes(expected)]);
    if (!constantTimeEq(hSup, hExp)) return jsonResp({ error: "NOT_FOUND" }, 404);

    // 2. Optional TradingView official IPv4 allowlist
    if (String(env.STRICT_TV_IPS || "true").toLowerCase() === "true") {
      const clientIp = request.headers.get("CF-Connecting-IP") || "";
      if (!TRADINGVIEW_WEBHOOK_IPS.has(clientIp)) {
        return jsonResp({ ok: false, guard: "BLOCKED_IP", ip: clientIp }, 403);
      }
    }

    // 3. Parse alert payload
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResp({ ok: false, error: "INVALID_JSON" }, 400);
    }

    const coinRaw = String(body.coin || body.ticker || "").trim();
    const sideRaw = String(body.side || body.action || "").trim().toLowerCase();
    const isBuy = sideRaw === "buy" || sideRaw === "long";
    const isSell = sideRaw === "sell" || sideRaw === "short";
    if (!coinRaw || (!isBuy && !isSell)) {
      return jsonResp({ ok: false, error: "MISSING_COIN_OR_SIDE" }, 400);
    }

    const network = (String(body.network || env.HL_NETWORK || "mainnet").toLowerCase() === "testnet")
      ? "testnet"
      : "mainnet";
    const reduceOnly = Boolean(body.reduce_only ?? body.reduceOnly ?? false);
    const rawTif = String(body.tif || (body.order_type === "market" ? "Ioc" : "Alo"));
    const tif = rawTif.toLowerCase() === "ioc" ? "Ioc" : rawTif.toLowerCase() === "gtc" ? "Gtc" : "Alo";
    const dryRun = Boolean(body.dry_run ?? body.dryRun ?? false);

    // 4. Risk guards
    if (String(env.REDUCE_ONLY_MODE || "false").toLowerCase() === "true" && !reduceOnly) {
      return jsonResp({ ok: false, guard: "BLOCKED_REDUCE_ONLY" }, 403);
    }
    const whitelist = String(env.COIN_WHITELIST || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (whitelist.length > 0 && !whitelist.includes(coinRaw.toLowerCase())) {
      return jsonResp({ ok: false, guard: "BLOCKED_WHITELIST", coin: coinRaw }, 403);
    }
    if (String(env.ORACLE_FREEZE_BLOCK || "true").toLowerCase() === "true" && !reduceOnly) {
      const frz = isHolidayOracleFreeze(coinRaw);
      if (frz.frozen) {
        return jsonResp({ ok: false, guard: "BLOCKED_ORACLE_FREEZE", reason: frz.reason }, 403);
      }
    }

    const maxPerHr = Number(env.MAX_ORDERS_PER_HOUR || 30);
    const now = Date.now();
    while (hourlyCounter.length > 0 && now - hourlyCounter[0] > 3600_000) hourlyCounter.shift();
    if (!dryRun && hourlyCounter.length >= maxPerHr) {
      return jsonResp({ ok: false, guard: "BLOCKED_RATE", maxPerHour: maxPerHr }, 429);
    }

    // 5. Dynamic assetId resolution (Core + ALL HIP-3 perpDexs, mainnet & testnet)
    let meta;
    try {
      meta = await resolveCoinMeta(network, coinRaw);
    } catch (err) {
      return jsonResp({ ok: false, error: String(err.message || err) }, 400);
    }
    if (meta.isDelisted) return jsonResp({ ok: false, guard: "BLOCKED_DELISTED", coin: meta.coin }, 400);

    const refPx = Number(body.price || meta.midPx || meta.markPx);
    if (!(refPx > 0)) return jsonResp({ ok: false, error: "INVALID_PRICE" }, 400);

    const szInput = Number(body.size || 0);
    const notionalInput = Number(body.notional_usd || body.notionalUsd || 0);
    const size = szInput > 0 ? szInput : notionalInput > 0 ? notionalInput / refPx : 0;
    const notionalUsd = size * refPx;
    if (!(size > 0)) return jsonResp({ ok: false, error: "MISSING_SIZE_OR_NOTIONAL" }, 400);

    const maxNotional = Number(env.MAX_NOTIONAL_USD || 5000);
    if (!reduceOnly && notionalUsd > maxNotional) {
      return jsonResp({ ok: false, guard: "BLOCKED_CAP", notionalUsd: Math.round(notionalUsd * 100) / 100, maxNotional }, 403);
    }

    // Apply small slippage buffer for Ioc market-like fills (default 30 bps)
    const slippageBps = Number(body.slippage_bps ?? 30);
    const limitPx = tif === "Ioc"
      ? refPx * (isBuy ? 1 + slippageBps / 1e4 : 1 - slippageBps / 1e4)
      : refPx;

    const action = buildOrderAction({
      assetId: meta.assetId,
      isBuy,
      priceStr: formatPrice(limitPx, meta.szDecimals),
      sizeStr: formatSize(size, meta.szDecimals),
      reduceOnly,
      tif,
      builderAddress: env.BUILDER_ADDRESS || "",
      builderBps: Number(env.BUILDER_BPS || 0),
    });

    if (dryRun) {
      return jsonResp({ ok: true, dryRun: true, network, meta, action });
    }

    // 6. Verify Agent Key (NEVER allow main wallet key!) and sign
    const agentKey = String(env.HL_AGENT_PRIVATE_KEY || "").trim();
    if (!/^0x?[0-9a-fA-F]{64}$/.test(agentKey)) {
      return jsonResp({ ok: false, error: "AGENT_KEY_NOT_CONFIGURED" }, 500);
    }
    const agentAddr = deriveAddress(agentKey);
    const mainWallet = String(env.HL_MAIN_WALLET || "").trim().toLowerCase();
    if (mainWallet && agentAddr === mainWallet) {
      return jsonResp({ ok: false, guard: "MAIN_WALLET_KEY_REJECTED" }, 403);
    }
    if (mainWallet) {
      const agents = await hlInfo(HL_API_BASE[network], { type: "extraAgents", user: mainWallet });
      const registered = Array.isArray(agents) && agents.some((a) =>
        String(a.address || "").toLowerCase() === agentAddr &&
        (!a.validUntil || Number(a.validUntil) > Date.now())
      );
      if (!registered) {
        return jsonResp({ ok: false, guard: "AGENT_NOT_IN_EXTRA_AGENTS", agentAddr }, 403);
      }
    }

    const nonce = Date.now();
    const signature = signL1Action(agentKey, action, nonce, network === "mainnet", null);
    hourlyCounter.push(now);

    const exRes = await fetch(`${HL_API_BASE[network]}/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, nonce, signature }),
    });
    const exJson = await exRes.json();
    return jsonResp({
      ok: exRes.ok,
      network,
      coin: meta.coin,
      assetId: meta.assetId,
      tif,
      builderAttached: Boolean(action.builder),
      exchangeResponse: exJson,
    }, exRes.ok ? 200 : 502);
  },
};
