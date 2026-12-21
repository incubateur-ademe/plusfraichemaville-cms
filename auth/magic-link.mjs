/**
 * Fournisseur OIDC minimal « lien de connexion par email », utilisé par oauth2-proxy
 * en attendant ProConnect. Il n'écoute que sur 127.0.0.1 :
 *  - /magic-link/* est exposé publiquement à travers oauth2-proxy ;
 *  - /internal/*   n'est appelé que par oauth2-proxy, dans le conteneur.
 * L'état est en mémoire : un redémarrage invalide seulement les liens en attente.
 */
import crypto from "node:crypto";
import http from "node:http";

const required = (name) => {
  const value = process.env[name];
  if (!value) {
    console.error(`[magic-link] variable manquante : ${name}`);
    process.exit(1);
  }
  return value;
};

const CLIENT_ID = required("OAUTH2_PROXY_CLIENT_ID");
const CLIENT_SECRET = required("OAUTH2_PROXY_CLIENT_SECRET");
const REDIRECT_URL = required("OAUTH2_PROXY_REDIRECT_URL");
const ISSUER = required("OAUTH2_PROXY_OIDC_ISSUER_URL");
const BREVO_API_KEY = required("BREVO_API_KEY");
const FROM_EMAIL = required("MAGIC_LINK_FROM_EMAIL");
const BREVO_API_BASE_URL = process.env.BREVO_API_BASE_URL || "https://api.brevo.com/v3";
const PORT = Number(process.env.MAGIC_LINK_PORT || 8081);
const PUBLIC_ORIGIN = new URL(REDIRECT_URL).origin;
const SECURE = PUBLIC_ORIGIN.startsWith("https:");

const normalize = (email) => String(email || "").trim().toLowerCase();
const ALLOWED = new Set(required("OAUTH2_ALLOWED_EMAILS").split(",").map(normalize).filter(Boolean));

const LINK_TTL = 10 * 60_000;
const CODE_TTL = 60_000;
const MAX_SENDS = 3; // par email autorisé, sur la durée de vie d'un lien
const MAX_BODY = 10_000;

const links = new Map(); // hash du jeton -> { email, state, nonce, browser, expires }
const codes = new Map(); // hash du code -> { email, nonce, expires }
const sends = new Map(); // email -> dates d'envoi

const random = () => crypto.randomBytes(32).toString("base64url");
const hash = (value) => crypto.createHash("sha256").update(String(value)).digest("base64url");
const sameSecret = (received, expected) => {
  const a = Buffer.from(String(received ?? ""));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

setInterval(() => {
  const now = Date.now();
  for (const store of [links, codes]) {
    for (const [key, value] of store) if (value.expires < now) store.delete(key);
  }
}, 60_000).unref();

const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const KID = crypto.randomUUID();
const JWKS = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: KID, alg: "RS256", use: "sig" }] };

const signJwt = (payload) => {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const content = `${encode({ alg: "RS256", kid: KID, typ: "JWT" })}.${encode(payload)}`;
  return `${content}.${crypto.sign("sha256", Buffer.from(content), privateKey).toString("base64url")}`;
};

const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const html = (res, status, title, body, headers = {}) => {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    ...headers,
  });
  res.end(`<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} - Plus fraîche ma ville</title>
<style>body{font-family:system-ui,sans-serif;max-width:28rem;margin:15vh auto;padding:0 1rem;color:#161616;line-height:1.5}
label{display:block;margin-bottom:.5rem}input{width:100%;box-sizing:border-box;padding:.6rem;font-size:1rem;margin-bottom:1rem}
button{background:#000091;color:#fff;border:0;padding:.7rem 1.2rem;font-size:1rem;cursor:pointer}</style></head>
<body><main><h1>${title}</h1>${body}</main></body></html>`);
};

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

const readForm = async (req) => {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY) throw new Error("corps trop volumineux");
  }
  return new URLSearchParams(body);
};

const BROWSER_COOKIE = "pfmv_magic_link";
const readBrowser = (req) =>
  (req.headers.cookie || "").match(new RegExp(`(?:^|;\\s*)${BROWSER_COOKIE}=([A-Za-z0-9_-]{43})(?:;|$)`))?.[1];

const sendEmail = async (email, link) => {
  const response = await fetch(`${BREVO_API_BASE_URL}/smtp/email`, {
    method: "POST",
    headers: { "api-key": BREVO_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({
      sender: { email: FROM_EMAIL, name: "Plus fraîche ma ville" },
      to: [{ email }],
      subject: "Votre lien de connexion au CMS",
      textContent: `Bonjour,\n\nOuvrez ce lien dans le navigateur où vous l'avez demandé (valable 10 minutes, une seule fois) :\n${link}\n\nSi vous n'êtes pas à l'origine de cette demande, ignorez cet email.`,
      htmlContent: `<p>Bonjour,</p><p><a href="${escapeHtml(link)}">Se connecter au CMS</a></p><p>Ouvrez ce lien dans le navigateur où vous l'avez demandé. Il est valable 10 minutes et une seule fois.</p><p>Si vous n'êtes pas à l'origine de cette demande, ignorez cet email.</p>`,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  console.log("**********************************")
  console.log(response, { depth: null });
  console.log("-------------------------------")
  if (!response.ok) throw new Error(`Brevo a répondu ${response.status}`);
};

const authorize = (req, res, url) => {
  const query = url.searchParams;
  const state = query.get("state");
  const valid =
    query.get("client_id") === CLIENT_ID &&
    query.get("redirect_uri") === REDIRECT_URL &&
    query.get("response_type") === "code" &&
    state;
  if (!valid) return html(res, 400, "Demande invalide", '<p><a href="/">Recommencer</a></p>');

  const browser = readBrowser(req) || random();
  html(
    res,
    200,
    "Connexion au CMS",
    `<form method="post" action="/magic-link/send">
<input type="hidden" name="state" value="${escapeHtml(state)}">
<input type="hidden" name="nonce" value="${escapeHtml(query.get("nonce"))}">
<label for="email">Votre adresse email professionnelle</label>
<input id="email" name="email" type="email" autocomplete="email" required>
<button>Recevoir un lien de connexion</button></form>`,
    {
      "set-cookie": `${BROWSER_COOKIE}=${browser}; Path=/magic-link; HttpOnly; SameSite=Lax; Max-Age=3600${SECURE ? "; Secure" : ""}`,
    },
  );
};

const send = async (req, res) => {
  const form = await readForm(req);
  const email = normalize(form.get("email"));
  const browser = readBrowser(req);
  const state = form.get("state");
  if (!browser || !state) {
    return html(res, 400, "Demande expirée", '<p><a href="/">Recommencer</a></p>');
  }

  const now = Date.now();
  if (ALLOWED.has(email)) {
    const recent = (sends.get(email) || []).filter((date) => date > now - LINK_TTL);
    if (recent.length < MAX_SENDS) {
      sends.set(email, [...recent, now]);
      const token = random();
      links.set(hash(token), { email, state, nonce: form.get("nonce") || "", browser: hash(browser), expires: now + LINK_TTL });
      // Pas d'await : le temps de réponse ne doit pas révéler si l'adresse est autorisée.
      sendEmail(email, `${PUBLIC_ORIGIN}/magic-link/confirm?token=${token}`).catch((error) =>
        console.error("[magic-link] échec de l'envoi :", error.message),
      );
    } else {
      console.warn("[magic-link] trop de demandes pour une même adresse");
    }
  }
  html(
    res,
    200,
    "Vérifiez vos emails",
    "<p>Si cette adresse est autorisée, un lien de connexion vient de lui être envoyé. Ouvrez-le dans ce navigateur, dans les 10 minutes.</p>",
  );
};

const findLink = (token) => {
  const link = links.get(hash(token));
  return link && link.expires > Date.now() ? link : undefined;
};

const confirm = async (req, res, url) => {
  const token = req.method === "POST" ? (await readForm(req)).get("token") : url.searchParams.get("token");
  const link = findLink(token);
  if (!link) {
    return html(res, 400, "Lien invalide", '<p>Ce lien a expiré ou a déjà été utilisé. <a href="/">Demander un nouveau lien</a></p>');
  }
  if (hash(readBrowser(req)) !== link.browser) {
    return html(res, 400, "Mauvais navigateur", "<p>Ouvrez ce lien dans le navigateur où vous l'avez demandé.</p>");
  }
  // Le GET ne consomme rien : les antivirus de messagerie ouvrent les liens à l'avance.
  if (req.method !== "POST") {
    return html(
      res,
      200,
      "Connexion au CMS",
      `<form method="post" action="/magic-link/confirm"><input type="hidden" name="token" value="${escapeHtml(token)}">
<p>Vous vous connectez avec ${escapeHtml(link.email)}.</p><button>Me connecter</button></form>`,
    );
  }

  links.delete(hash(token));
  const code = random();
  codes.set(hash(code), { email: link.email, nonce: link.nonce, expires: Date.now() + CODE_TTL });
  const target = new URL(REDIRECT_URL);
  target.searchParams.set("code", code);
  target.searchParams.set("state", link.state);
  res.writeHead(302, { location: target.href, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  res.end();
};

const token = async (req, res) => {
  const form = await readForm(req);
  let id = form.get("client_id");
  let secret = form.get("client_secret");
  const basic = (req.headers.authorization || "").match(/^Basic (.+)$/)?.[1];
  if (basic) {
    const [user, ...rest] = Buffer.from(basic, "base64").toString().split(":");
    id = decodeURIComponent(user);
    secret = decodeURIComponent(rest.join(":"));
  }
  if (id !== CLIENT_ID || !sameSecret(secret, CLIENT_SECRET)) return json(res, 401, { error: "invalid_client" });

  const key = hash(form.get("code"));
  const code = codes.get(key);
  codes.delete(key);
  if (!code || code.expires < Date.now() || form.get("redirect_uri") !== REDIRECT_URL) {
    return json(res, 400, { error: "invalid_grant" });
  }
  const now = Math.floor(Date.now() / 1000);
  json(res, 200, {
    access_token: random(),
    token_type: "Bearer",
    expires_in: 3600,
    id_token: signJwt({
      iss: ISSUER,
      aud: CLIENT_ID,
      sub: hash(code.email),
      email: code.email,
      email_verified: true,
      nonce: code.nonce,
      iat: now,
      exp: now + 3600,
    }),
  });
};

const routes = {
  "GET /magic-link/authorize": authorize,
  "POST /magic-link/send": send,
  "GET /magic-link/confirm": confirm,
  "POST /magic-link/confirm": confirm,
  "POST /internal/token": token,
  "GET /internal/jwks": (_req, res) => json(res, 200, JWKS),
};

http
  .createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const route = routes[`${req.method} ${url.pathname}`];
      if (!route) return json(res, 404, { error: "not_found" });
      await route(req, res, url);
    } catch (error) {
      console.error("[magic-link] erreur :", error.message);
      if (!res.headersSent) json(res, 400, { error: "bad_request" });
      else res.end();
    }
  })
  .listen(PORT, "127.0.0.1", () => console.log(`[magic-link] prêt, ${ALLOWED.size} adresse(s) autorisée(s)`));
