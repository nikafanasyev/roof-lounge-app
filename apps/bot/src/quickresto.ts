import { createClient } from "@supabase/supabase-js";
import { createHash, randomBytes } from "node:crypto";
import { env } from "./env";

// Интеграция со внутренним (недокументированным) API бэк-офиса Quick Resto —
// тем же, которым пользуется веб-панель hu554.quickresto.ru. Официального
// вебхука на события "смена открыта/закрыта" у Quick Resto нет (проверено —
// список поддерживаемых триггеров у сторонних интеграторов ограничен заказами
// и счетами), поэтому единственный способ узнать об открытии смены —
// периодически опрашивать тот же эндпоинт, который дёргает браузер.
//
// Что именно опрашиваем и почему это работает — см.
// claude/quickresto-shift-integration.md в проекте (там же тестовый скрипт,
// которым это было проверено на реальных данных).

interface QuickRestoEmployeeRaw {
  id: number;
  pin?: string;
  telegramId?: string;
  firstName?: string;
  lastName?: string;
}

interface QuickRestoEmployee {
  id: number;
  pin: string;
  telegramId: string | null;
  name: string;
}

interface WorkshiftStatementRaw {
  startTime: number;
  endTime: number;
}

export interface QuickRestoShiftEvent {
  type: "opened" | "closed";
  employee: { id: number; name: string; telegramId: string | null };
  at: Date;
}

const EMPLOYEES_PATH =
  "/platform/data/personnel.employee/select?start=0&count=150&groupField%5B%5D=role&groupDir%5B%5D=asc&businessDayOffsetInMs=43200000&timeZone=-180";

function workshiftPath(employeeId: number) {
  return (
    `/platform/data/personnel.salary.workshift_statement/select?start=0&count=150&mode=currentPeriod` +
    `&ownerContextId=${employeeId}&ownerContextClassName=ru.edgex.quickresto.modules.personnel.employee.Employee` +
    `&businessDayOffsetInMs=43200000&timeZone=-180`
  );
}

// --- HTTP-клиент с ручной cookie-jar (fetch в Node не хранит cookies сам) ---

// Авторизация Quick Resto с 09.2026 идёт через Keycloak (id.quickresto.ru) —
// OAuth2 Authorization Code + PKCE, а не простой POST логин/пароль, как
// раньше (старый путь /platform/j_spring_security_check Quick Resto убрал —
// отсюда и HTTP 404 при попытке логина по старой схеме). Восстановлено по
// реальным запросам живого входа в бэк-офис (см.
// claude/quickresto-shift-integration.md — там же ссылка на отдельный
// standalone-скрипт revenue-report.mjs, на котором схема была впервые
// проверена вручную):
//   1. GET  id.quickresto.ru/realms/QR/protocol/openid-connect/auth?...   → HTML с формой email
//   2. POST .../login-actions/authenticate?...  (identifier+identifierType) → HTML с формой пароля
//   3. POST .../login-actions/authenticate?...  (password+credentialId)     → 302 с ?code=... в Location
//   4. POST id.quickresto.ru/realms/QR/protocol/openid-connect/token (code+code_verifier) → access_token/refresh_token
//   5. Запросы к данным — с заголовком Authorization: Bearer <access_token>

const QR_CLIENT_ID = "qrbo-frontend";
const QR_REDIRECT_URI = `https://${env.QR_HOST}/`;
const QR_SCOPE = "openid qr profile email";

const QR_BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
  "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.8",
};

// Куки нужны только во время самого прохождения формы логина у Keycloak
// (AUTH_SESSION_ID и т.п.) — данные Quick Resto после логина отдаёт уже по
// Bearer-токену, без кук.
const cookieJar = new Map<string, string>();
let accessToken: string | null = null;
let refreshTokenValue: string | null = null;
let accessTokenExpiresAt = 0;

function storeCookies(res: Response) {
  const setCookie =
    typeof (res.headers as { getSetCookie?: () => string[] }).getSetCookie === "function"
      ? (res.headers as unknown as { getSetCookie: () => string[] }).getSetCookie()
      : res.headers.get("set-cookie")
        ? [res.headers.get("set-cookie")!]
        : [];
  for (const raw of setCookie) {
    const pair = raw.split(";")[0];
    const idx = pair.indexOf("=");
    if (idx === -1) continue;
    cookieJar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
  }
}

function cookieHeader() {
  return [...cookieJar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

// Низкоуровневый fetch с ручным редиректом (redirect: "manual") — нужен,
// чтобы самим поймать 302 с ?code=... на шаге пароля, и чтобы не терять куки
// на промежуточных хопах, которые fetch({redirect:"follow"}) от нас прячет.
function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function qrRawFetch(url: string, init: RequestInit = {}) {
  // Сеть Railway до серверов Quick Resto иногда рвётся на уровне TCP/TLS
  // (ETIMEDOUT при чтении) — это не HTTP-ошибка и не долетает до res.status,
  // fetch() просто бросает исключение. Дважды повторяем сам запрос с
  // небольшой паузой, прежде чем сдаться — отсеивает разовые обрывы; если
  // рвётся стабильно на каждой попытке, это уже не чинится retry (см. лог —
  // там будет видно, что все 3 попытки изнутри упали одинаково).
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        redirect: "manual",
        headers: { ...QR_BROWSER_HEADERS, ...(init.headers ?? {}), Cookie: cookieHeader() },
      });
      storeCookies(res);
      return res;
    } catch (err) {
      lastErr = err;
      console.error(`Quick Resto: сетевой сбой запроса (попытка ${attempt}/3) к ${url.split("?")[0]}:`, err);
      if (attempt < 3) await sleep(1500 * attempt);
    }
  }
  throw lastErr;
}

async function qrFollowRedirects(url: string) {
  let current = url;
  for (let i = 0; i < 10; i++) {
    const res = await qrRawFetch(current, { method: "GET" });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      current = new URL(location, current).toString();
      continue;
    }
    return res;
  }
  throw new Error("Quick Resto: слишком много редиректов при открытии формы логина.");
}

// URL следующего шага формы логина (Keycloak) спрятан в JSON (kcContext),
// который рендерит клиентский React (Keycloakify-тема), а не в обычном
// HTML-атрибуте action="" — ищем его где угодно в ответе.
function extractAuthenticateAction(html: string): string | null {
  // На странице логина (organization-aware тема) оказывается НЕСКОЛЬКО ссылок
  // на login-actions/authenticate — не только форма логина, но и блок
  // соцпровайдеров/организации ("social"/"providers" в kcContext). Простой
  // поиск "первого попавшегося loginAction" иногда цеплял не ту ссылку, и
  // пароль улетал не туда. Канонiчное поле формы в kcContext — это именно
  // "url":{"loginAction":"...", ...} (верхнеуровневый объект url, который
  // Keycloakify-тема использует для <form action>), поэтому ищем loginAction
  // СТРОГО внутри объекта "url", а не где угодно в документе.
  const scoped = html.match(/"url"\s*:\s*\{[^{}]*"loginAction"\s*:\s*"([^"]+)"/);
  const generic =
    scoped?.[1] ??
    html.match(/"loginAction"\s*:\s*"([^"]+)"/)?.[1] ??
    html.match(/["=](https:\/\/[a-zA-Z0-9.-]+\/realms\/[^"'\s]+\/login-actions\/authenticate\?[^"'\s\\]+)["'\\]/)?.[1];
  if (!generic) return null;
  return generic.replace(/&amp;/g, "&").replace(/\\u0026/g, "&").replace(/\\\//g, "/");
}

async function login() {
  // Бот гоняет login() на каждом неудачном тике опроса (раз в
  // QR_POLL_INTERVAL_MS) — в отличие от одноразового запуска
  // revenue-report.mjs. Если не чистить cookieJar, куки от предыдущей
  // (возможно, неудачной) попытки логина остаются в памяти процесса и
  // Keycloak может решить, что сессия уже есть, и вместо чистой формы
  // логина отдать какую-то другую страницу (не 302) — начинаем каждую
  // попытку с нуля.
  cookieJar.clear();
  const codeVerifier = randomBytes(48).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const state = randomBytes(16).toString("base64url");

  const authorizeParams = new URLSearchParams({
    client_id: QR_CLIENT_ID,
    redirect_uri: QR_REDIRECT_URI,
    response_type: "code",
    response_mode: "query",
    scope: QR_SCOPE,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });

  // Шаг 1: открыть форму логина (шаг email).
  let res = await qrFollowRedirects(`https://${env.QR_ID_HOST}/realms/QR/protocol/openid-connect/auth?${authorizeParams}`);
  let html = await res.text();
  let actionUrl = extractAuthenticateAction(html);
  if (!actionUrl) {
    throw new Error("Quick Resto: не нашёл форму логина (шаг email) — возможно, снова поменяли вёрстку страницы входа.");
  }
  console.log(`Quick Resto: шаг 1 (email) → ${actionUrl}`);

  // Шаг 2: отправить email.
  res = await qrRawFetch(actionUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ identifier: env.QR_LOGIN, identifierType: "loginOrEmail" }).toString(),
  });
  html = await res.text();
  actionUrl = extractAuthenticateAction(html);
  if (!actionUrl) {
    throw new Error("Quick Resto: не нашёл форму логина (шаг пароль) — либо неверный логин, либо снова поменяли вёрстку.");
  }
  console.log(`Quick Resto: шаг 2 (пароль) → ${actionUrl}`);

  // Шаг 3: отправить пароль — в ответ должен прийти 302 с ?code=... в Location.
  res = await qrRawFetch(actionUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: env.QR_PASSWORD, credentialId: "" }).toString(),
  });
  const location = res.headers.get("location");
  if (res.status !== 302 || !location) {
    const body = await res.text();
    const looksLikeBadCreds = /invalid username or password|неверный логин|неверные учётные|invalid-user-credentials/i.test(body);
    // kcContext.message.summary — текст ошибки формы, если Keycloak его туда
    // кладёт (может быть на другом языке/в другом поле — не гарантировано).
    const messageMatch = body.match(/"message"\s*:\s*\{[^}]*"summary"\s*:\s*"([^"]+)"/);
    // Сколько раз в ответе вообще встречается ссылка на login-actions/authenticate —
    // если больше одной, extractAuthenticateAction на предыдущем шаге мог
    // зацепить не ту (например, ссылку "другой способ входа"/организации).
    const authenticateLinkCount = (body.match(/\/login-actions\/authenticate\?/g) ?? []).length;
    const snippet = body.replace(/\s+/g, " ").trim().slice(0, 1500);
    throw new Error(
      looksLikeBadCreds
        ? "Quick Resto: неверный логин или пароль (проверь QR_LOGIN/QR_PASSWORD в переменных окружения)."
        : `Quick Resto: логин не удался (ожидался редирект с кодом авторизации, получили HTTP ${res.status}). ` +
          `Пароль длиной ${env.QR_PASSWORD.length} символов. Сообщение Keycloak: ${messageMatch?.[1] ?? "не найдено"}. ` +
          `Ссылок login-actions/authenticate в ответе: ${authenticateLinkCount}. Начало ответа: ${snippet}`,
    );
  }
  const code = new URL(location).searchParams.get("code");
  if (!code) throw new Error("Quick Resto: в редиректе после логина нет параметра code.");

  // Шаг 4: обменять code на access/refresh токены.
  const tokenRes = await qrRawFetch(`https://${env.QR_ID_HOST}/realms/QR/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: QR_CLIENT_ID,
      redirect_uri: QR_REDIRECT_URI,
      code_verifier: codeVerifier,
    }).toString(),
  });
  if (!tokenRes.ok) throw new Error(`Quick Resto: обмен кода на токен не удался (HTTP ${tokenRes.status}).`);
  const tokenData = (await tokenRes.json()) as { access_token: string; refresh_token?: string; expires_in?: number };
  accessToken = tokenData.access_token;
  refreshTokenValue = tokenData.refresh_token ?? null;
  accessTokenExpiresAt = Date.now() + (tokenData.expires_in ?? 60) * 1000 - 5000;
}

async function refreshAccessToken() {
  if (!refreshTokenValue) {
    await login();
    return;
  }
  const res = await qrRawFetch(`https://${env.QR_ID_HOST}/realms/QR/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshTokenValue, client_id: QR_CLIENT_ID }).toString(),
  });
  if (!res.ok) {
    await login(); // refresh-токен тоже протух — логинимся заново
    return;
  }
  const tokenData = (await res.json()) as { access_token: string; refresh_token?: string; expires_in?: number };
  accessToken = tokenData.access_token;
  refreshTokenValue = tokenData.refresh_token ?? refreshTokenValue;
  accessTokenExpiresAt = Date.now() + (tokenData.expires_in ?? 60) * 1000 - 5000;
}

// Бот дёргает запросы к Quick Resto из нескольких мест параллельно —
// фоновый опрос tick() (раз в QR_POLL_INTERVAL_MS) и ручные команды вроде
// /revenue в любой момент поверх него. login()/refreshAccessToken() — это
// несколько последовательных запросов, которые делят один и тот же
// cookieJar/accessToken; если два вызова пойдут одновременно, они будут
// затирать куки друг друга посреди чужого флоу (на практике это и
// происходило — то Keycloak возвращал форму логина заново вместо редиректа,
// то редирект приходил без code). Поэтому вся авторизация идёт через общий
// "замок": если логин/рефреш уже идёт, остальные просто ждут его результата
// вместо того, чтобы начинать свой.
let authInFlight: Promise<void> | null = null;

function withAuthLock(run: () => Promise<void>): Promise<void> {
  if (!authInFlight) {
    authInFlight = run().finally(() => {
      authInFlight = null;
    });
  }
  return authInFlight;
}

async function ensureLoggedIn() {
  if (accessToken && Date.now() < accessTokenExpiresAt) return;
  await withAuthLock(() => (accessToken ? refreshAccessToken() : login()));
}

async function qrFetch(path: string, init: RequestInit = {}) {
  await ensureLoggedIn();
  return fetch(`https://${env.QR_HOST}${path}`, {
    ...init,
    headers: {
      Accept: "application/json, text/plain, */*",
      ...(init.headers ?? {}),
      Authorization: `Bearer ${accessToken}`,
    },
  });
}

async function qrFetchJson<T>(path: string): Promise<T> {
  let res = await qrFetch(path);
  if (res.status === 401 || res.status === 403) {
    await withAuthLock(() => refreshAccessToken());
    res = await qrFetch(path);
  }
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Quick Resto: HTTP ${res.status} на ${path}`);
  }
  return JSON.parse(text) as T;
}

async function qrFetchJsonPost<T>(path: string, body: unknown): Promise<T> {
  const init: RequestInit = {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
  };
  let res = await qrFetch(path, init);
  if (res.status === 401 || res.status === 403) {
    await withAuthLock(() => refreshAccessToken());
    res = await qrFetch(path, init);
  }
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Quick Resto: HTTP ${res.status} на ${path} — ${text.slice(0, 500)}`);
  }
  return JSON.parse(text) as T;
}

// businessDayOffsetInMs/timeZone повторяются во всех запросах к этому
// кабинету Quick Resto (см. crmCustomerPath ниже) — похоже, это настройки
// конкретного заведения (часовой пояс -180 = UTC+3, Москва), а не что-то,
// что нужно считать динамически.
const QR_TIME_PARAMS = "businessDayOffsetInMs=43200000&timeZone=-180";

const CRM_CUSTOMER_CLASS_NAME = "ru.edgex.quickresto.modules.crm.customer.CrmCustomer";

interface CrmCustomerCreateResult {
  id: number;
}

/**
 * Создание карты лояльности гостю через Quick Resto — реверс-инжинирено из
 * реального трафика админки Quick Resto (DevTools → Network, снято Никитой
 * 08.11.2026) при создании тестового клиента + привязке телефона + QR-
 * идентификатора. Три последовательных POST'а, во всех трёх customerId из
 * первого шага передаётся как ownerContextId.
 *
 * Важно: это ВСЕГДА создаёт НОВОГО клиента в Quick Resto — если у гостя уже
 * есть карточка в Quick Resto (например, завёл кассир вручную раньше с тем
 * же номером), получится дубль. Для гостей, кто регистрируется САМ через
 * приложение (см. обсуждение с Никитой — "создавать будем только через
 * приложение"), это ожидаемо: наша база guests с телефонным входом
 * заведомо отдельная от CRM-синхронизации (см. комментарий выше про
 * syncCrmCustomers — именно поэтому туда НЕ пишется phone).
 */
export async function createLoyaltyCardInQuickResto(input: {
  lastName: string;
  firstName: string;
  middleName?: string;
  birthDate?: string; // ISO YYYY-MM-DD; у гостей из CRM Quick Resto может не быть
  gender?: "male" | "female";
  phone?: string; // уже нормализован на стороне миниаппа, формат "7XXXXXXXXXX"
  /**
   * Если у гостя уже есть клиент в Quick Resto (предыдущая попытка создала
   * его, но упала на привязке телефона/QR — см. обсуждение с Никитой:
   * номер оказался уже занят другим клиентом) — передать его id сюда,
   * чтобы повторная попытка не плодила второго клиента, а доделывала
   * оставшиеся шаги у уже существующего.
   */
  existingCustomerId?: number;
}): Promise<{ customerId: number; qrKey: string }> {
  const regTime = () => Date.now();

  // Шаг 1 — создать самого клиента (пропускаем, если уже создан раньше).
  let customerId = input.existingCustomerId;
  if (!customerId) {
    const customer = await qrFetchJsonPost<CrmCustomerCreateResult>(
      `/platform/data/crm.customer/create?regTime=${regTime()}&${QR_TIME_PARAMS}`,
      {
        className: CRM_CUSTOMER_CLASS_NAME,
        deleted: false,
        internal: true,
        hidden: false,
        originType: "BO",
        lastFrontRevision: false,
        disabled: false,
        blocked: false,
        title: "",
        pushToCouchDbLocal: false,
        pushToCouchDb: false,
        permanent: false,
        lastName: input.lastName,
        firstName: input.firstName,
        ...(input.middleName ? { middleName: input.middleName } : {}),
        ...(input.birthDate ? { dateOfBirth: input.birthDate } : {}),
        ...(input.gender ? { sex: input.gender } : {}),
      },
    );
    customerId = customer.id;
  }
  const ownerParams = `ownerContextId=${customerId}&ownerContextClassName=${CRM_CUSTOMER_CLASS_NAME}`;

  // Шаг 2 — привязать телефон. Quick Resto сам отправляет номер с ведущей
  // "8" (не "+7") — на их же тестовой записи было "88888888888" для
  // "+7..." номера, поэтому приводим к тому же виду, а не берём наш "7...".
  if (input.phone) {
    const phoneForQr = "8" + input.phone.replace(/^7/, "");
    await qrFetchJsonPost(`/platform/data/crm.customer.contacts/create?${ownerParams}&regTime=${regTime()}&${QR_TIME_PARAMS}`, {
      className: "ru.edgex.quickresto.modules.crm.customer.contacts.ContactMethod",
      type: "phoneNumber",
      value: phoneForQr,
    });
  }

  // Шаг 3 — создать QR-идентификатор. В реальном трафике браузер сам
  // генерирует "key" и отправляет его в запросе (сервер не присваивает его
  // сам) — воспроизводим тем же способом, случайной строкой.
  const qrKey = randomBytes(12).toString("hex");
  await qrFetchJsonPost(`/platform/data/crm.customer.tokens/create?${ownerParams}&regTime=${regTime()}&${QR_TIME_PARAMS}`, {
    className: "ru.edgex.quickresto.modules.crm.customer.tokens.CrmToken",
    type: "qrGuest",
    entry: "qrCode",
    key: qrKey,
  });

  return { customerId: customerId!, qrKey };
}

// --- Выручка по кальянной категории (перенесено из hookah_bot/quickresto.py,
// уже работающего в проде для того же заведения — see get_revenue_by_days) ---

const HOOKAH_GROUP_ID = 147;
const HOOKAH_GROUP_CLASS = "ru.edgex.quickresto.modules.warehouse.nomenclature.dish.DishCategory";
const REPORT_PATH = "/platform/data/front.reports.orders_by_storecategory/select";

interface QuickRestoReportResponse {
  ds?: { type?: string; object?: { totalSum?: number } }[];
  utilityData?: { aggregates?: { totalSum?: number } };
}

// Тот же отчёт, что использует веб-панель для карточки "Выручка" — отфильтрован
// по группе товаров "Кальян" (id=147). businessDayOffsetInMs/timeZone — те же
// магические константы, что и в остальных запросах этого файла (МСК, business
// day начинается в полдень по UTC).
async function fetchRevenueForRange(sinceMs: number, tillMs: number): Promise<number> {
  const params = new URLSearchParams({
    mode: "dateFilter",
    chartsEnabled: "true",
    "extParams[className]": "DateFilter",
    "extParams[dateRange][start]": String(sinceMs),
    "extParams[dateRange][end]": String(tillMs),
    "extParams[dateFrom]": String(sinceMs),
    "extParams[dateTo]": String(tillMs),
    "customParams[includeNestedGroups][eq]": "false",
    "filterField[]": "groupStoreItem",
    "filterOperator[]": "contains",
    "filterValue[0][0][branch]": "true",
    "filterValue[0][0][deleted]": "false",
    "filterValue[0][0][title]": "Кальян",
    "filterValue[0][0][id]": String(HOOKAH_GROUP_ID),
    "filterValue[0][0][className]": HOOKAH_GROUP_CLASS,
    "filterValue[0][0][_SyntheticId]": `${HOOKAH_GROUP_ID}${HOOKAH_GROUP_CLASS}`,
    businessDayOffsetInMs: "43200000",
    timeZone: "-180",
  });

  const data = await qrFetchJson<QuickRestoReportResponse>(`${REPORT_PATH}?${params.toString()}`);

  const branchItem = (data.ds ?? []).find((item) => item.type === "branchItem");
  if (branchItem?.object?.totalSum != null) return Number(branchItem.object.totalSum);
  return Number(data.utilityData?.aggregates?.totalSum ?? 0);
}

// Тот же отчёт без фильтра по категории — вся выручка заведения за диапазон
// (нужна, чтобы получить "бар/кухня" = всё минус кальяны, см. get_month_revenue
// в hookah_bot/quickresto.py — там та же логика totalSum − hookah).
async function fetchTotalRevenueForRange(sinceMs: number, tillMs: number): Promise<number> {
  const params = new URLSearchParams({
    mode: "dateFilter",
    chartsEnabled: "true",
    "extParams[className]": "DateFilter",
    "extParams[dateRange][start]": String(sinceMs),
    "extParams[dateRange][end]": String(tillMs),
    "extParams[dateFrom]": String(sinceMs),
    "extParams[dateTo]": String(tillMs),
    businessDayOffsetInMs: "43200000",
    timeZone: "-180",
  });
  const data = await qrFetchJson<QuickRestoReportResponse>(`${REPORT_PATH}?${params.toString()}`);
  return Number(data.utilityData?.aggregates?.totalSum ?? 0);
}

// Границы одного бизнес-дня (11:00-11:00 МСК) в UTC-миллисекундах для даты,
// заданной в любой таймзоне, плюс ISO-дата этого бизнес-дня (для записи в
// shift_payroll.date) — общее для всех функций выручки ниже.
function businessDayRangeMs(date: Date): { sinceMs: number; tillMs: number; isoDate: string } {
  const msk = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const y = Number(msk.find((p) => p.type === "year")!.value);
  const m = Number(msk.find((p) => p.type === "month")!.value);
  const d = Number(msk.find((p) => p.type === "day")!.value);

  // 11:00 МСК = 08:00 UTC (МСК = UTC+3, без перехода на летнее время).
  const sinceMs = Date.UTC(y, m - 1, d, 8, 0, 0);
  return { sinceMs, tillMs: sinceMs + 24 * 60 * 60 * 1000, isoDate: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` };
}

// Выручка по кальянной категории за один бизнес-день: с 11:00 до 11:00
// следующего дня по московскому времени (то же окно, что использует
// hookah_bot для дневной сверки — совпадает с businessDayOffsetInMs=12ч).
export async function fetchHookahRevenueForDate(date: Date): Promise<number> {
  const { sinceMs, tillMs } = businessDayRangeMs(date);
  return fetchRevenueForRange(sinceMs, tillMs);
}

// Выручка по кальянам, "бар/кухня" (всё остальное) и общая — за один
// бизнес-день. hookah/barKitchen оставлены для истории и команды /revenue,
// начисление ЗП (ниже) теперь считается от total у обеих ролей.
export async function fetchRevenueSplitForDate(date: Date): Promise<{ hookah: number; barKitchen: number; total: number; isoDate: string }> {
  const { sinceMs, tillMs, isoDate } = businessDayRangeMs(date);
  const [hookah, total] = await Promise.all([fetchRevenueForRange(sinceMs, tillMs), fetchTotalRevenueForRange(sinceMs, tillMs)]);
  return { hookah, barKitchen: Math.max(0, total - hookah), total, isoDate };
}

// --- Нал/безнал (см. 0019_monthly_cash_split.sql и запрос Никиты 12.11.2026:
// "как-то следить за налом и безналом") ---
//
// Источник — отдельный отчёт Quick Resto "Финансовый отчёт"
// (finances.reports.financial, Финансы → Финансовый отчёт в бэк-офисе), НЕ
// orders_by_storecategory, которым считается обычная выручка выше. Найден и
// проверен на реальных данных 12.11.2026 (через DevTools, см. обсуждение с
// Никитой) — отдаёт плоский список строк отчёта за произвольный диапазон
// дат одним запросом (не постранично и не поддеревьям, несмотря на то что
// в интерфейсе строки разворачиваются лениво). Нужные строки —
// "Сумма продаж наличные"/"Сумма продаж безналичные" под "Общая выручка" —
// это ОБЩИЕ суммы по заведению (оба фискальных регистратора, ФР2 и
// Виртуальный ФР, вместе — Никита подтвердил, что разбивка по регистраторам
// в приложении не нужна).
interface FinancialReportRow {
  object?: { account?: string; sum?: number };
}
interface FinancialReportResponse {
  ds?: FinancialReportRow[];
}

const FINANCIAL_REPORT_PATH = "/platform/data/finances.reports.financial/select";

export async function fetchCashCashlessSplit(sinceMs: number, tillMs: number): Promise<{ cash: number; cashless: number }> {
  const params = new URLSearchParams({
    start: "0",
    count: "150",
    mode: "mainFilter",
    "extParams[className]": "mainFilter",
    "extParams[dateRange][start]": String(sinceMs),
    "extParams[dateRange][end]": String(tillMs),
    "extParams[dateFrom]": String(sinceMs),
    "extParams[dateTo]": String(tillMs),
    businessDayOffsetInMs: "43200000",
    timeZone: "-180",
  });
  const data = await qrFetchJson<FinancialReportResponse>(`${FINANCIAL_REPORT_PATH}?${params.toString()}`);
  let cash = 0;
  let cashless = 0;
  let returns = 0;
  for (const row of data.ds ?? []) {
    if (row.object?.account === "Сумма продаж наличные") cash = Number(row.object.sum ?? 0);
    if (row.object?.account === "Сумма продаж безналичные") cashless = Number(row.object.sum ?? 0);
    if (row.object?.account === "Возвраты") returns = Number(row.object.sum ?? 0);
  }
  // "Общая выручка" в Quick Resto = нал + безнал − возвраты (сверено с таблицей
  // Никиты 12.11.2026: 175 288,5 + 824 938,25 − 12 903 = 987 323,75). Возвраты
  // уходят с безнала, поэтому вычитаем их оттуда — иначе нал+безнал больше выручки.
  cashless -= returns;
  return { cash, cashless };
}

/** Все строки финансового отчёта за диапазон (для диагностики /cashdebug). */
export async function fetchFinancialReportRows(sinceMs: number, tillMs: number): Promise<{ account: string; sum: number }[]> {
  const params = new URLSearchParams({
    start: "0",
    count: "150",
    mode: "mainFilter",
    "extParams[className]": "mainFilter",
    "extParams[dateRange][start]": String(sinceMs),
    "extParams[dateRange][end]": String(tillMs),
    "extParams[dateFrom]": String(sinceMs),
    "extParams[dateTo]": String(tillMs),
    businessDayOffsetInMs: "43200000",
    timeZone: "-180",
  });
  const data = await qrFetchJson<FinancialReportResponse>(`${FINANCIAL_REPORT_PATH}?${params.toString()}`);
  return (data.ds ?? []).map((r) => ({ account: String(r.object?.account ?? ""), sum: Number(r.object?.sum ?? 0) }));
}

/** Диагностика нал/безнал: по бизнес-дням (11:00–11:00 МСК) + все строки отчёта за весь диапазон. */
export async function debugCashSplit(fromIso: string, toIso: string) {
  const days: { iso: string; cash: number; cashless: number }[] = [];
  const start = new Date(`${fromIso}T12:00:00+03:00`);
  const end = new Date(`${toIso}T12:00:00+03:00`);
  for (let d = new Date(start); d <= end; d = new Date(d.getTime() + 86400000)) {
    const { sinceMs, tillMs, isoDate } = businessDayRangeMs(d);
    const r = await fetchCashCashlessSplit(sinceMs, tillMs);
    days.push({ iso: isoDate, ...r });
  }
  const first = businessDayRangeMs(start);
  const last = businessDayRangeMs(end);
  const rows = await fetchFinancialReportRows(first.sinceMs, last.tillMs);
  return { days, rows };
}

// Границы месяца по бизнес-дням (11:00 МСК — 11:00 МСК), см. комментарий внутри.
function monthRangeMs(monthKey: string): { sinceMs: number; tillMs: number } {
  const [y, m] = monthKey.split("-").map(Number);
  // 00:00 МСК = 21:00 UTC предыдущего дня (МСК = UTC+3).
  // Бизнес-день Roof Lounge идёт с 11:00 до 11:00 МСК (как в выручке и таблице),
  // поэтому месяц — от 11:00 1-го числа до 11:00 1-го следующего месяца, а
  // ещё не закрытый текущий бизнес-день в сумму не берём.
  const sinceMs = Date.UTC(y, m - 1, 1, 8, 0, 0);
  let tillMs = Date.UTC(y, m, 1, 8, 0, 0);
  const nowMs = Date.now();
  const dayMs = 86400000;
  const currentDayStart = Math.floor((nowMs - 8 * 3600_000) / dayMs) * dayMs + 8 * 3600_000;
  if (currentDayStart < tillMs) tillMs = currentDayStart;
  return { sinceMs, tillMs };
}

export async function syncMonthlyCashSplit(supabase: SupabaseClient, monthKey: string): Promise<{ cash: number; cashless: number }> {
  const { sinceMs, tillMs } = monthRangeMs(monthKey);
  const { cash, cashless } = await fetchCashCashlessSplit(sinceMs, tillMs);
  const { error } = await supabase
    .from("monthly_cash_split")
    .upsert({ month_key: monthKey, cash, cashless, synced_at: new Date().toISOString() });
  if (error) console.error("Quick Resto: ошибка записи monthly_cash_split:", error);
  return { cash, cashless };
}

// --- Начисление ЗП по закрытой смене (см. supabase/migrations/0004_staff_payroll.sql) ---

type SalaryModel =
  | { type: "fixed"; value: number }
  | { type: "percent"; value: number }
  | { type: "fixed_plus_percent"; base: number; percent: number };

// Актуальная формула (подтверждена Никитой 28.09.2026): 8,5% от ОБЩЕЙ
// выручки заведения за бизнес-день (бар+кальяны+кухня, не только категория
// "Кальян") — каждому сотруднику на смене отдельно, независимо от роли и от
// того, сколько человек в этот день работали (если на кальянах вдвоём — оба
// получают по 8,5%, а не половину каждому). Раньше здесь была
// формула "1000₽+15% от кальянной выручки" (только для роли "кальяны", для
// бара формулы не было вообще) — заменена этой единой формулой. Используется,
// только если у сотрудника ещё не проставлена своя salary_model в Supabase.
// Рабочие роли в графике (кухня и клининг добавлены 12.11.2026).
type WorkRole = "bar" | "hookah" | "kitchen" | "cleaning" | "waiter";
// Кухня и клининг не заходят на терминал Quick Resto по ПИН — сверку графика с
// терминалом для них пропускаем (начисляем по графику).
const TERMINAL_ROLES: WorkRole[] = ["bar", "hookah"];
const ROLE_NAMES: Record<WorkRole, string> = { bar: "бар", hookah: "кальяны", kitchen: "кухня", cleaning: "клининг", waiter: "официант" };

const DEFAULT_SALARY_MODEL: SalaryModel = { type: "percent", value: 8.5 };

function computeSalary(model: SalaryModel, revenue: number): number {
  if (model.type === "fixed") return model.value;
  if (model.type === "percent") return Math.round((revenue * model.value) / 100);
  return Math.round(model.base + (revenue * model.percent) / 100);
}

async function fetchStaffSalaryModel(supabase: SupabaseClient, staffId: string): Promise<SalaryModel | null> {
  const { data, error } = await supabase.from("staff").select("salary_model").eq("id", staffId).maybeSingle();
  if (error) {
    console.error("Quick Resto: не удалось прочитать salary_model сотрудника:", error.message);
    return null;
  }
  return (data?.salary_model as SalaryModel | null) ?? null;
}

/** Сколько получает за день человек, закрывший и кухню, и клининг (кроме воскресенья). */
const COMBINED_KITCHEN_CLEANING_SALARY = 10250;

async function writeShiftPayrollForRole(
  supabase: SupabaseClient,
  shiftRowId: string | null,
  staffId: string,
  role: WorkRole,
  revenue: number,
  isoDate: string,
  salaryOverride?: number,
): Promise<{ ok: true } | { ok: false; error: string }> {
  let model = await fetchStaffSalaryModel(supabase, staffId);
  if (!model) model = DEFAULT_SALARY_MODEL; // 8,5% от общей выручки — дефолт для обеих ролей, см. миграцию 0004
  const salary = salaryOverride ?? computeSalary(model, revenue);

  const { error } = await supabase
    .from("shift_payroll")
    .insert({ staff_id: staffId, shift_id: shiftRowId, role, date: isoDate, revenue, salary });
  if (error) {
    // Раньше ошибка записи только логировалась и терялась — вызывающий код
    // (processScheduledDate) считал дату обработанной, даже если начисление
    // по факту не записалось (см. обсуждение с Никитой 13.10.2026: бот
    // отвечал "Готово", а начисления не было). Теперь ошибка возвращается
    // наверх и попадает в ответ /accrue и кнопки "Начислить ЗП за день".
    console.error(`Quick Resto: не удалось записать начисление (${role}):`, error.message);
    return { ok: false, error: error.message };
  }
  console.log(
    `Quick Resto: начислено ${ROLE_NAMES[role]} — ${salary} ₽ (выручка ${Math.round(revenue)} ₽) за ${isoDate}, staff=${staffId}`,
  );
  return { ok: true };
}

// --- Сверка графика с Quick Resto (см. supabase/migrations/0005_schedule_payroll_issues.sql) ---
//
// Источник истины "кто на какой роли" — график, который руководитель
// составляет заранее в мини-аппе (раздел "График и начисления"), а не
// реал-тайм действия в чек-листе смены: их ненадёжно сопоставлять с ролью на
// лету, поэтому сверка происходит на следующий день, пакетно, с фактическими
// данными Quick Resto за уже закрывшийся бизнес-день.

export interface PayrollIssueEvent {
  date: string; // ISO-дата (YYYY-MM-DD)
  role: WorkRole;
  expectedStaffName: string;
  actualStaffNames: string[];
}

async function fetchStaffName(supabase: SupabaseClient, staffId: string): Promise<string> {
  const { data } = await supabase.from("staff").select("name").eq("id", staffId).maybeSingle();
  return (data?.name as string | undefined) ?? staffId;
}

async function writePayrollIssue(
  supabase: SupabaseClient,
  onIssue: (event: PayrollIssueEvent) => void | Promise<void>,
  dateIso: string,
  role: WorkRole,
  expectedStaffId: string,
  actualStaffIds: string[],
  revenue: number,
) {
  const { error } = await supabase
    .from("payroll_issues")
    .insert({ date: dateIso, role, expected_staff_id: expectedStaffId, actual_staff_ids: actualStaffIds, revenue });
  if (error) {
    console.error(`Quick Resto: не удалось записать расхождение графика (${dateIso}, ${role}):`, error.message);
    return;
  }
  console.log(`Quick Resto: график не совпал с Quick Resto — ${dateIso}, роль ${ROLE_NAMES[role]}. Начисление отложено.`);

  const expectedStaffName = await fetchStaffName(supabase, expectedStaffId);
  const actualStaffNames = await Promise.all(actualStaffIds.map((id) => fetchStaffName(supabase, id)));
  await onIssue({ date: dateIso, role, expectedStaffName, actualStaffNames });
}

/**
 * ВАЖНО: проверка обязательно по staff_id, а не только по date+role — в
 * schedule_entries на одну дату/роль может быть несколько строк (подмена/
 * передача смены: один сотрудник открыл, другой закрыл под той же ролью).
 * Раньше проверялось только date+role — как только ПЕРВЫЙ из них получал
 * начисление (запись в shift_payroll), роль на эту дату считалась "уже
 * обработанной" целиком, и второй сотрудник из schedule_entries на ту же
 * дату/роль тихо пропускался навсегда — ни ежедневное задание, ни ручной
 * /accrue/пересчёт из приложения его больше не трогали (см. разбор с
 * Никитой 11.11.2026: "При этом — начисления нет", хотя бот ответил "уже
 * всё начислено ранее"). payroll_issues — аналогично, expected_staff_id
 * у отложенного расхождения относится к конкретному человеку, а не ко
 * всем, кто когда-либо стоял на этой роли в этот день.
 */
async function alreadyHandled(supabase: SupabaseClient, dateIso: string, role: WorkRole, staffId: string): Promise<boolean> {
  const [payroll, issue] = await Promise.all([
    supabase.from("shift_payroll").select("id").eq("date", dateIso).eq("role", role).eq("staff_id", staffId).limit(1),
    supabase.from("payroll_issues").select("id").eq("date", dateIso).eq("role", role).eq("expected_staff_id", staffId).limit(1),
  ]);
  return Boolean(payroll.data?.length) || Boolean(issue.data?.length);
}

// Кто реально работал в бизнес-день [sinceMs, tillMs) по Quick Resto —
// пробегаем всех сотрудников терминала и смотрим, есть ли у них запись смены,
// пересекающая это окно (см. ту же логику, что и в watchQuickRestoShifts —
// startTime===endTime означает ещё не закрытую смену).
async function resolveActualWorkedStaffIds(
  supabase: SupabaseClient,
  employees: QuickRestoEmployee[],
  sinceMs: number,
  tillMs: number,
): Promise<Set<string>> {
  const workedStaffIds = new Set<string>();
  for (const employee of employees) {
    let records: WorkshiftStatementRaw[];
    try {
      records = await fetchShiftRecords(employee.id);
    } catch (err) {
      console.error(`Quick Resto: не удалось получить смены сотрудника ${employee.id} для сверки с графиком:`, err);
      continue;
    }
    const worked = records.some((r) => r.startTime < tillMs && r.endTime > sinceMs);
    if (!worked) continue;
    const staffId = await upsertStaffForEmployee(supabase, employee);
    if (staffId) workedStaffIds.add(staffId);
  }
  return workedStaffIds;
}

/** Сверяет график на одну дату с Quick Resto и либо начисляет, либо откладывает начисление (см. writePayrollIssue). */
/**
 * reconcile=true — старое поведение: сверяет график с тем, кто реально зашёл
 * по ПИН-коду на терминале Quick Resto, и при расхождении откладывает
 * начисление в payroll_issues (см. writePayrollIssue). Требует персональных
 * ПИН-кодов у сотрудников — пока их нет, поэтому сейчас везде вызывается с
 * reconcile=false.
 *
 * reconcile=false — простой режим (включён 11.10.2026, см.
 * claude/quickresto-shift-integration.md): начисляет каждому, кто стоит в
 * графике на дату/роль, без сверки с терминалом. Именно так раньше начисляли
 * вручную бэкфиллом — теперь то же самое делает бот сам каждый день.
 */
/**
 * Уведомляет один раз на дату (см. schedule_notices в
 * supabase/migrations/0012_salary_screen.sql), что на эту дату вообще не
 * был выставлен график — раньше processScheduledDate в этом случае просто
 * молча завершался (ни начисления, ни уведомления, ни записи в
 * payroll_issues), и пропущенный день было невозможно заметить. Как
 * только руководитель задним числом внесёт график на эту дату, следующий
 * же запуск ежедневного задания (оно само пересматривает последние 7 дней,
 * см. runDailyPayrollJob) подхватит его и начислит автоматически — отдельный
 * бэкфилл не нужен, если прошло не больше недели (для более старых дат есть
 * /accrue, см. index.ts).
 */
async function notifyMissingScheduleOnce(
  supabase: SupabaseClient,
  onMissingSchedule: (dateIso: string) => void | Promise<void>,
  dateIso: string,
) {
  const { error: insertError } = await supabase.from("schedule_notices").insert({ date: dateIso });
  if (insertError) return; // уже уведомляли по этой дате (unique violation) — не спамим
  console.log(`Quick Resto: график на ${dateIso} не выставлен — ЗП не начислена, уведомляю руководителя.`);
  await onMissingSchedule(dateIso);
}

export type ProcessScheduledDateResult =
  | { status: "read_error"; error: string }
  | { status: "no_schedule" }
  | { status: "already_handled" } // график есть, но по всем ролям уже что-то записано (начисление или расхождение) ранее
  | { status: "revenue_fetch_failed"; error: string }
  | { status: "employees_fetch_failed"; error: string }
  | { status: "accrued"; roles: string[] } // reconcile:false — начислено по этим ролям
  | { status: "deferred"; roles: string[] } // reconcile:true — расхождение, начисление отложено в payroll_issues
  | { status: "write_failed"; errors: string[] }; // начисление не записалось (ошибка Supabase) — раньше терялось молча

/**
 * Возвращает структурированный результат (см. ProcessScheduledDateResult) —
 * раньше функция в половине случаев молча завершалась без начисления И без
 * сигнала об этом вызывающему коду: /accrue и кнопка "Начислить ЗП за день"
 * в ответ всегда писали "Готово", даже если на самом деле ничего не
 * произошло (не смогли прочитать график, не получили выручку из Quick
 * Resto, не смогли записать строку в shift_payroll). См. обсуждение с
 * Никитой 13.10.2026: "а начисления нет... кнопка начисления нужна".
 */
async function processScheduledDate(
  supabase: SupabaseClient,
  onIssue: (event: PayrollIssueEvent) => void | Promise<void>,
  onMissingSchedule: (dateIso: string) => void | Promise<void>,
  dateIso: string,
  reconcile: boolean,
): Promise<ProcessScheduledDateResult> {
  const { data: scheduleRows, error } = await supabase.from("schedule_entries").select("staff_id, role").eq("date", dateIso);
  if (error) {
    console.error(`Quick Resto: не удалось прочитать график на ${dateIso}:`, error.message);
    return { status: "read_error", error: error.message };
  }
  // Ручной «Пересчитать»: начисления тем, кого в графике на этот день уже нет (убрали или
  // заменили), — снимаем. Раньше пересчёт только доначислял, и у убранного из смены ЗП
  // оставалась (27.12.2026). Ежедневная автосверка этого не делает.
  if (!reconcile) {
    const sched = (scheduleRows ?? []) as { staff_id: string; role: WorkRole }[];
    const { data: accrued } = await supabase.from("shift_payroll").select("id, staff_id, role").eq("date", dateIso);
    const stale = ((accrued ?? []) as { id: string; staff_id: string; role: string | null }[]).filter(
      (p) => !sched.some((e) => e.staff_id === p.staff_id && (!p.role || e.role === p.role)),
    );
    if (stale.length) {
      const { error: delErr } = await supabase.from("shift_payroll").delete().in("id", stale.map((p) => p.id));
      if (delErr) console.error(`Начисления вне графика за ${dateIso} не удалены:`, delErr.message);
      else console.log(`Сняты начисления вне графика за ${dateIso}: ${stale.length}`);
    }
  }
  if (!scheduleRows?.length) {
    await notifyMissingScheduleOnce(supabase, onMissingSchedule, dateIso);
    return { status: "no_schedule" };
  }

  const pendingRoles: { staff_id: string; role: WorkRole }[] = [];
  for (const row of scheduleRows as { staff_id: string; role: WorkRole }[]) {
    if (!(await alreadyHandled(supabase, dateIso, row.role, row.staff_id))) pendingRoles.push(row);
  }
  if (!pendingRoles.length) return { status: "already_handled" };

  // Полдень МСК того дня — однозначно попадает в нужный бизнес-день независимо
  // от того, в какой момент по UTC выполняется задание.
  const middayMsk = new Date(`${dateIso}T12:00:00+03:00`);

  let split: { total: number };
  try {
    split = await fetchRevenueSplitForDate(middayMsk);
  } catch (err) {
    console.error(`Quick Resto: не удалось получить выручку за ${dateIso}:`, err);
    return { status: "revenue_fetch_failed", error: String(err) };
  }

  if (!reconcile) {
    // Начисление теперь считается от общей выручки заведения (не от
    // кальянной/барной по отдельности) — см. DEFAULT_SALARY_MODEL выше.
    const accruedRoles: string[] = [];
    const writeErrors: string[] = [];
    // Кухня + клининг одним человеком в один день (кроме воскресенья) — за день
    // ровно COMBINED_KITCHEN_CLEANING_SALARY: клининг по обычной ставке, кухня —
    // остаток до этой суммы (запрос Никиты 19.11.2026, Азиза).
    const dow = new Date(`${dateIso}T12:00:00+03:00`).getUTCDay();
    const kitchenOverride = new Map<string, number>();
    if (dow !== 0) {
      for (const { staff_id, role } of pendingRoles) {
        if (role !== "kitchen") continue;
        const alsoCleaning = (scheduleRows as { staff_id: string; role: WorkRole }[]).some((r) => r.staff_id === staff_id && r.role === "cleaning");
        if (!alsoCleaning) continue;
        const model = (await fetchStaffSalaryModel(supabase, staff_id)) ?? DEFAULT_SALARY_MODEL;
        kitchenOverride.set(staff_id, Math.max(0, COMBINED_KITCHEN_CLEANING_SALARY - computeSalary(model, split.total)));
      }
    }
    for (const { staff_id, role } of pendingRoles) {
      const override = role === "kitchen" ? kitchenOverride.get(staff_id) : undefined;
      const result = await writeShiftPayrollForRole(supabase, null, staff_id, role, split.total, dateIso, override);
      if (result.ok) accruedRoles.push(role);
      else writeErrors.push(`${role}: ${result.error}`);
    }
    if (writeErrors.length) return { status: "write_failed", errors: writeErrors };
    return { status: "accrued", roles: accruedRoles };
  }

  let employees: QuickRestoEmployee[];
  try {
    employees = await fetchEmployees();
  } catch (err) {
    console.error(`Quick Resto: не удалось получить сотрудников для сверки графика на ${dateIso}:`, err);
    return { status: "employees_fetch_failed", error: String(err) };
  }

  const { sinceMs, tillMs } = businessDayRangeMs(middayMsk);
  const workedStaffIds = await resolveActualWorkedStaffIds(supabase, employees, sinceMs, tillMs);

  const accruedRoles: string[] = [];
  const deferredRoles: string[] = [];
  const writeErrors: string[] = [];
  for (const { staff_id, role } of pendingRoles) {
    const revenue = split.total;
    if (workedStaffIds.has(staff_id) || !TERMINAL_ROLES.includes(role)) {
      const result = await writeShiftPayrollForRole(supabase, null, staff_id, role, revenue, dateIso);
      if (result.ok) accruedRoles.push(role);
      else writeErrors.push(`${role}: ${result.error}`);
    } else {
      await writePayrollIssue(supabase, onIssue, dateIso, role, staff_id, [...workedStaffIds], revenue);
      deferredRoles.push(role);
    }
  }
  if (writeErrors.length) return { status: "write_failed", errors: writeErrors };
  if (deferredRoles.length) return { status: "deferred", roles: deferredRoles };
  return { status: "accrued", roles: accruedRoles };
}

function mskDateIso(offsetDays: number): string {
  const shifted = new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000);
  const parts = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(shifted);
  const y = parts.find((p) => p.type === "year")!.value;
  const m = parts.find((p) => p.type === "month")!.value;
  const d = parts.find((p) => p.type === "day")!.value;
  return `${y}-${m}-${d}`;
}

/**
 * Ежедневное начисление ЗП, в 10:00 МСК. К этому времени бар уже точно
 * закрыт всю ночь, и выручка за бизнес-день (11:00-11:00) больше не
 * изменится. Смотрим не только "вчера", но и последнюю неделю назад — так
 * подхватываются пропущенные дни, если по какой-то причине задание не
 * сработало вовремя (processScheduledDate сам пропускает уже обработанные).
 */
async function runDailyPayrollJob(
  supabase: SupabaseClient,
  onIssue: (event: PayrollIssueEvent) => void | Promise<void>,
  onMissingSchedule: (dateIso: string) => void | Promise<void>,
  reconcile: boolean,
) {
  for (let offset = -1; offset >= -7; offset--) {
    await processScheduledDate(supabase, onIssue, onMissingSchedule, mskDateIso(offset), reconcile);
  }
}

function msUntilNextMoscowHour(hour: number): number {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "Europe/Moscow",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const h = Number(parts.find((p) => p.type === "hour")!.value);
  const m = Number(parts.find((p) => p.type === "minute")!.value);
  const s = Number(parts.find((p) => p.type === "second")!.value);
  const nowSeconds = h * 3600 + m * 60 + s;
  const targetSeconds = hour * 3600;
  const diffSeconds = targetSeconds > nowSeconds ? targetSeconds - nowSeconds : 24 * 3600 - (nowSeconds - targetSeconds);
  return diffSeconds * 1000;
}

const PAYROLL_JOB_HOUR_MSK = 10;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Планирует runDailyPayrollJob на 10:00 МСК каждый день (первый запуск — на
 * ближайшие 10:00). onIssue вызывается на каждое расхождение графика с Quick
 * Resto — для уведомления руководителя в Telegram (см. index.ts).
 */
export function scheduleDailyPayrollJob(
  onIssue: (event: PayrollIssueEvent) => void | Promise<void>,
  onMissingSchedule: (dateIso: string) => void | Promise<void>,
  options: { reconcile?: boolean } = {},
) {
  const reconcile = options.reconcile ?? false; // см. processScheduledDate — сверка по ПИНу пока недоступна
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  function run() {
    runDailyPayrollJob(supabase, onIssue, onMissingSchedule, reconcile).catch((err) => console.error("Quick Resto: ошибка ежедневного начисления ЗП:", err));
    setTimeout(run, ONE_DAY_MS);
  }
  const delay = msUntilNextMoscowHour(PAYROLL_JOB_HOUR_MSK);
  setTimeout(run, delay);
  console.log(
    `Quick Resto: ежедневное начисление ЗП запланировано на ${PAYROLL_JOB_HOUR_MSK}:00 МСК (через ${Math.round(delay / 60000)} мин, reconcile=${reconcile})`,
  );
}

/**
 * Ручное начисление ЗП за конкретную дату (команда /accrue в index.ts) — для
 * бэкфилла, когда график внесли задним числом больше чем на 7 дней назад
 * (дальше этого окна runDailyPayrollJob уже не заглядывает сам). reconcile
 * всегда false — сверка по ПИН-коду пока недоступна (см. processScheduledDate).
 */
export async function manuallyAccrueDate(
  dateIso: string,
  onIssue: (event: PayrollIssueEvent) => void | Promise<void>,
  onMissingSchedule: (dateIso: string) => void | Promise<void>,
): Promise<ProcessScheduledDateResult> {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  return processScheduledDate(supabase, onIssue, onMissingSchedule, dateIso, false);
}

async function fetchEmployees(): Promise<QuickRestoEmployee[]> {
  const data = await qrFetchJson<{ ds?: { object: QuickRestoEmployeeRaw }[] }>(EMPLOYEES_PATH);
  return (data.ds ?? [])
    .map((d) => d.object)
    .filter((e): e is QuickRestoEmployeeRaw & { pin: string } => !!e.pin) // без ПИНа — служебные записи, не сотрудники на терминале
    .map((e) => ({
      id: e.id,
      pin: e.pin,
      telegramId: e.telegramId?.trim() || null,
      name: `${e.lastName ?? ""} ${e.firstName ?? ""}`.trim() || `Сотрудник #${e.id}`,
    }));
}

// Признак открытой смены — startTime === endTime (Quick Resto дублирует старт
// в конец, пока сотрудник не закрыл смену на терминале; не null, не "сейчас").
//
// Возвращаем ВЕСЬ список записей (отсортированный по возрастанию startTime),
// а не только последнюю: если сотрудник успел открыть и закрыть смену
// несколько раз подряд быстрее интервала опроса, на очередном тике видна
// только эта история целиком — единственный способ не потерять промежуточные
// переходы (сравнение "было/стало" по одной последней записи их тихо теряет).
async function fetchShiftRecords(employeeId: number): Promise<WorkshiftStatementRaw[]> {
  const data = await qrFetchJson<{ ds?: { object: WorkshiftStatementRaw }[] }>(workshiftPath(employeeId));
  return (data.ds ?? []).map((d) => d.object).sort((a, b) => a.startTime - b.startTime);
}

// Часы работы заведения (QR_POLL_START_HOUR/END_HOUR) заданы в московском
// времени, а Railway крутит контейнер в UTC — date.getHours() без явной
// таймзоны сверял бы их с UTC-часом и мог включать/выключать опрос не тогда.
function isOperatingHours(date: Date, startHour: number, endHour: number): boolean {
  const hour = Number(
    new Intl.DateTimeFormat("ru-RU", { hour: "2-digit", hour12: false, timeZone: "Europe/Moscow" }).format(date),
  );
  if (startHour === endHour) return true; // 0 = не ограничиваем
  if (startHour < endHour) return hour >= startHour && hour < endHour;
  return hour >= startHour || hour < endHour; // диапазон через полночь, например 10..4
}

// --- Синхронизация с нашей БД (staff + shifts, см. supabase/migrations/0001_init.sql) ---

// В проекте нет сгенерированных Database-типов для Supabase (см. notify.ts —
// там та же ситуация), поэтому без явной типизации схемы .insert()/.update()
// на новых для бота таблицах (staff, shifts) TypeScript выводит их как never.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SupabaseClient = any;

// Те же пункты, что и в дефолтных заготовках apps/miniapp/src/data/seed.ts
// (BAR_OPEN_CHECKLIST/BAR_CLOSE_CHECKLIST/HOOKAH_OPEN_CHECKLIST/HOOKAH_CLOSE_CHECKLIST)
// — держать в синхроне вручную, общего пакета между miniapp и bot сейчас нет.
// Новую строку смены создаём сразу с этими пунктами по каждой роли (done:
// false), а не пустыми массивами: иначе мини-апп при первой загрузке
// подставлял бы то, что случайно было в его локальном сторе (например, уже
// отмеченный чек-лист с прошлой смены), и экран открытия мог бы решить, что
// чек-лист уже пройден. Полный текст пунктов — см. seed.ts, здесь только id
// и label, чтобы файл не раздувался; главное, чтобы id совпадали построчно.
const DEFAULT_BAR_OPEN_CHECKLIST = [
  { id: "bar-o-1", section: "Подготовка зала", label: "Включить свет, вытяжку, приток, термопот, кофемашину, музыку (отрегулировать громкость во втором зале), лампочки, стены во 2 зале", done: false },
  { id: "bar-o-2", section: "Подготовка зала", label: "Проверить закрытие предыдущей смены (чистота диванов, столов, меню, ламп и т.д.), убрать все недочёты", done: false },
  { id: "bar-o-3", section: "Подготовка зала", label: "Проверить часы и распределить по подразделениям", done: false },
  { id: "bar-o-4", section: "Подготовка зала", label: "Протереть столы на веранде", done: false },
  { id: "bar-o-5", section: "Открытие кассовой смены", label: "Пересчитать наличные в кассе", done: false },
  { id: "bar-o-6", section: "Открытие кассовой смены", label: "Открыть кассовую смену на планшете", done: false },
  { id: "bar-o-7", section: "Открытие рабочей зоны", label: "Проверка рабочей техники: льдогенератор, холодильник, кофемашина, термопот", done: false },
  { id: "bar-o-8", section: "Открытие рабочей зоны", label: "Пополнить всё необходимое для смены: пюре, сиропы, фрукты, алкоголь, чай и т.д.", done: false },
  { id: "bar-o-9", section: "Открытие рабочей зоны", label: "Проверить заполнение холодильника с напитками", done: false },
  { id: "bar-o-10", section: "Открытие рабочей зоны", label: "Подготовить сервировку (салфетки для зала, минажи для веранды, приборы)", done: false },
  { id: "bar-o-11", section: "Открытие рабочей зоны", label: "Составить заказ на Сбер", done: false },
  { id: "bar-o-16", section: "Открытие рабочей зоны", label: "Написать стоп-лист", done: false },
  { id: "bar-o-12", section: "Контроль бронирований", label: "Проверить рабочий телефон (звук, уведомления, работу ВПН)", done: false },
  { id: "bar-o-13", section: "Контроль бронирований", label: "Проверить планшет с системой бронирования", done: false },
  { id: "bar-o-14", section: "Контроль бронирований", label: "Подтвердить новые брони, внести все бронирования в систему", done: false },
  { id: "bar-o-15", section: "Выполнение тех. задач", label: "Выполнить техническую задачу по графику дня (пн — морозилка, вт — термопот, ср — холодильник/ледген, чт — полки с посудой, пт — верхние полки, вс — барная станция/разморозить морозилку; каждый второй день — зарядка лампочек) и отправить фото в чат", done: false },
];
const DEFAULT_BAR_CLOSE_CHECKLIST = [
  { id: "bar-c-1", section: "Закрытие рабочей зоны", label: "Заполнить термопот", done: false },
  { id: "bar-c-2", section: "Закрытие рабочей зоны", label: "Замыть кофемашину", done: false },
  { id: "bar-c-3", section: "Закрытие рабочей зоны", label: "Замыть весь рабочий инвентарь", done: false },
  { id: "bar-c-4", section: "Закрытие рабочей зоны", label: "Протереть холодильник, ледогенератор, кофемашину и т.д.", done: false },
  { id: "bar-c-5", section: "Закрытие рабочей зоны", label: "Замыть раковину, барную станцию", done: false },
  { id: "bar-c-6", section: "Закрытие рабочей зоны", label: "Выполнить тех. задачу дня", done: false },
  { id: "bar-c-26", section: "Закрытие рабочей зоны", label: "Промывка кофемашины: Настройки → Глубокая очистка → Полная очистка машины; замочить капучинатор", done: false },
  { id: "bar-c-7", section: "Закрытие рабочей зоны", label: "Сфотографировать рабочую зону и отправить в чат", done: false },
  { id: "bar-c-8", section: "Проверка закрытия зала", label: "Диваны чистые", done: false },
  { id: "bar-c-9", section: "Проверка закрытия зала", label: "Столы чистые", done: false },
  { id: "bar-c-10", section: "Проверка закрытия зала", label: "Салфетницы заполнены", done: false },
  { id: "bar-c-11", section: "Проверка закрытия зала", label: "Холодильник заполнен", done: false },
  { id: "bar-c-12", section: "Закрытие кассовой смены", label: "Сверить данные терминала и ФР2", done: false },
  { id: "bar-c-13", section: "Закрытие кассовой смены", label: "Пересчитать наличные в кассе", done: false },
  { id: "bar-c-14", section: "Закрытие кассовой смены", label: "Провести сверку итогов", done: false },
  { id: "bar-c-15", section: "Закрытие кассовой смены", label: "Закрыть кассовую смену на планшете", done: false },
  { id: "bar-c-16", section: "Закрытие кассовой смены", label: "Отправить отчёт по смене с внесением всех расходов (фото отчётов по ФР2 и виртуалке, сверка итогов, текстовая часть: дата, выручка, безналичные, наличные, расходы, внесение, наличные в кассе)", done: false },
  { id: "bar-c-17", section: "Поставить технику на зарядку", label: "Телефон", done: false },
  { id: "bar-c-18", section: "Поставить технику на зарядку", label: "2 планшета", done: false },
  { id: "bar-c-19", section: "Поставить технику на зарядку", label: "Часы зал / веранда", done: false },
  { id: "bar-c-20", section: "Поставить технику на зарядку", label: "Лампы (раз в 4 дня)", done: false },
  { id: "bar-c-21", section: "Закрытие заведения", label: "Выключить приток, вытяжку", done: false },
  { id: "bar-c-22", section: "Закрытие заведения", label: "Выключить лампочки, стены в зале", done: false },
  { id: "bar-c-23", section: "Закрытие заведения", label: "Выключить музыку", done: false },
  { id: "bar-c-24", section: "Закрытие заведения", label: "Выключить свет в щитке", done: false },
  { id: "bar-c-25", section: "Закрытие заведения", label: "Закрыть заведение и оставить ключ", done: false },
];
const DEFAULT_HOOKAH_OPEN_CHECKLIST = [
  { id: "hookah-o-1", label: "Плита включена", done: false },
  { id: "hookah-o-2", label: "Кальянная станция/калауды чистые, по необходимости — исправить", done: false },
  { id: "hookah-o-3", label: "Проверить количество углей/мундштуков и т.п.", done: false },
  { id: "hookah-o-4", label: "Распаковать угли в достаточном количестве", done: false },
  { id: "hookah-o-5", label: "Мундштуки на столах заполнены", done: false },
  { id: "hookah-o-6", label: "Распаковать табаки по контейнерам (в случае необходимости)", done: false },
  { id: "hookah-o-7", label: "Проверить количество фруктов (минимальный остаток — 2 грейпфрута)", done: false },
  { id: "hookah-o-8", label: "Опустошить ведро с использованными углями по необходимости", done: false },
  { id: "hookah-o-9", label: "Написать стоп-лист (табаки, вкусы)", done: false },
];
const DEFAULT_HOOKAH_CLOSE_CHECKLIST = [
  { id: "hookah-c-1", label: "Плита для углей выключена", done: false },
  { id: "hookah-c-2", label: "Расставить кальяны по местам", done: false },
  { id: "hookah-c-3", label: "Протереть все поверхности кальянной станции влажной тряпкой, затем сухой — без разводов", done: false },
  { id: "hookah-c-4", label: "Промыть и просушить щипцы/ножи/шила/кадила", done: false },
  { id: "hookah-c-5", label: "Протереть печь для углей", done: false },
  { id: "hookah-c-6", label: "Протереть полки/контейнеры с табаком", done: false },
  { id: "hookah-c-7", label: "Сложить пустые контейнеры на их место", done: false },
  { id: "hookah-c-8", label: "Расставить чаши по форме на резинку для чаш", done: false },
  { id: "hookah-c-9", label: "Вымыть раковину и зону вокруг неё", done: false },
  { id: "hookah-c-10", label: "Промыть все шланги с мундштуками, протереть их без разводов", done: false },
  { id: "hookah-c-11", label: "Залить водой использованные угли так, чтобы не осталось ни одного угля в ведре", done: false },
  { id: "hookah-c-12", label: "Заполнить мундштучницы", done: false },
  { id: "hookah-c-13", label: "Выбросить весь накопившийся мусор", done: false },
  { id: "hookah-c-14", label: "Отправить фотоотчёт в чат о закрытии смены", done: false },
];

// Сотрудник привязывается к staff по telegram_id — это то же самое значение,
// что и telegramId в Quick Resto (поле руками заполняется в карточке
// сотрудника при найме). Роль не трогаем, если запись уже есть — иначе
// каждый опрос сбрасывал бы вручную выставленную роль "manager"/"master"
// обратно на дефолтную "staff".
async function upsertStaffForEmployee(supabase: SupabaseClient, employee: QuickRestoEmployee): Promise<string | null> {
  if (!employee.telegramId) return null;
  const telegramId = Number(employee.telegramId);
  if (!Number.isFinite(telegramId)) return null;

  const { data: existing, error: selectError } = await supabase
    .from("staff")
    .select("id, name")
    .eq("telegram_id", telegramId)
    .maybeSingle();
  if (selectError) {
    console.error("Quick Resto: не удалось прочитать staff:", selectError.message);
    return null;
  }
  if (existing) {
    if (existing.name !== employee.name) {
      await supabase.from("staff").update({ name: employee.name }).eq("id", existing.id as string);
    }
    return existing.id as string;
  }
  // Уволенный (telegram_id со знаком минус) — новую запись не создаём.
  const { data: archived } = await supabase.from("staff").select("id").eq("telegram_id", -telegramId).eq("archived", true).maybeSingle();
  if (archived) return archived.id as string;

  const { data: inserted, error: insertError } = await supabase
    .from("staff")
    .insert({ telegram_id: telegramId, name: employee.name, role: "staff" })
    .select("id")
    .single();
  if (insertError) {
    console.error("Quick Resto: не удалось создать запись в staff:", insertError.message);
    return null;
  }
  return inserted.id as string;
}

async function loadOpenShiftRowId(supabase: SupabaseClient): Promise<string | null> {
  const { data, error } = await supabase
    .from("shifts")
    .select("id, closed_at")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    console.error("Quick Resto: не удалось прочитать текущую смену:", error.message);
    return null;
  }
  if (data && !data.closed_at) return data.id as string;
  return null;
}

// Смену заведения в таблице shifts открывает и закрывает ТОЛЬКО мини-апп (кнопками
// зон с чек-листами и фото). Раньше вход по ПИН на терминале Quick Resto заводил
// здесь отдельную строку shifts, а выход последнего сотрудника закрывал строку
// приложения — из-за этого днём открытые бар/кальяны вечером показывались «не
// открыта» (фидбек Никиты 20.11.2026). Теперь Quick Resto учитывается только в
// памяти бота — для уведомления об открытии и завершения визитов гостей.
const QR_SESSION = "quick-resto-session";
async function openVenueShift(_supabase: SupabaseClient, _employee: QuickRestoEmployee, _openedAt: Date): Promise<string | null> {
  return QR_SESSION;
}

async function closeVenueShift(supabase: SupabaseClient, _shiftRowId: string, _employee: QuickRestoEmployee, _closedAt: Date) {
  // Строку shifts не трогаем (см. комментарий у openVenueShift) — только завершаем визиты гостей.
  await endAllActiveGuestVisits(supabase);
}

/**
 * Подстраховка на случай, если сотрудник забыл вручную завершить визит
 * гостя (кнопка "Завершить визит" у мастера/официанта, см.
 * apps/miniapp/src/screens/master/GuestProfile.tsx) — при закрытии смены
 * заведения считаем все ещё активные визиты завершёнными. См. обсуждение с
 * Никитой 11.10.2026: "вручную + подстраховка по закрытию смены".
 */
async function endAllActiveGuestVisits(supabase: SupabaseClient) {
  const { error } = await supabase
    .from("guests")
    .update({ active_table_number: null, active_visit_started_at: null })
    .not("active_table_number", "is", null);
  if (error) console.error("Quick Resto: не удалось завершить активные визиты гостей:", error.message);
}

/**
 * Опрашивает Quick Resto и синхронизирует статус смены заведения в таблицу
 * `shifts` (Shift.tsx читает её как есть, ничего в самом экране менять не
 * нужно). Модель: "смена заведения" считается открытой, пока хотя бы один
 * сотрудник числится вошедшим по ПИН-коду на терминале, и закрывается, когда
 * последний из вошедших закрывает смену. onEvent вызывается на каждом таком
 * переходе — для уведомления в Telegram.
 *
 * Важно про пропуски: если сотрудник забудет закрыть смену на терминале,
 * для нас (и для Quick Resto) она будет считаться открытой до тех пор, пока
 * кто-нибудь не закроет её вручную в бэк-офисе — это ограничение источника
 * данных, не самого опроса.
 */
async function safeNotify(onEvent: (event: QuickRestoShiftEvent) => void | Promise<void>, event: QuickRestoShiftEvent) {
  try {
    await onEvent(event);
  } catch (err) {
    // Ошибка отправки уведомления (например, sendMessage) не должна мешать
    // остальному опросу — строка в shifts к этому моменту уже записана.
    console.error("Quick Resto: не удалось обработать событие смены:", err);
  }
}

export function watchQuickRestoShifts(onEvent: (event: QuickRestoShiftEvent) => void | Promise<void>) {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);

  let employees: QuickRestoEmployee[] = [];
  let employeesLoadedAt = 0;
  // Для каждого сотрудника помним startTime и isOpen последней уже виденной
  // записи смены. На каждом тике нужно поймать оба вида переходов:
  //  1) та же самая запись (тот же startTime) сама закрылась — endTime стал
  //     реальным, startTime не изменился;
  //  2) появились новые записи (новый startTime) — сотрудник успел открыть
  //     (и, может, уже закрыть) смену один или несколько раз с прошлого
  //     опроса; при быстрых повторных ПИН-входах их может быть сразу
  //     несколько, и все они должны попасть в events по порядку.
  const lastKnown = new Map<number, { startTime: number; isOpen: boolean }>();
  const openEmployeeIds = new Set<number>();
  let currentShiftRowId: string | null = null;
  let warmedUp = false; // первый проход только запоминает состояние, событий не шлёт
  let tickCount = 0;

  async function tick() {
    const now = new Date();
    if (!isOperatingHours(now, env.QR_POLL_START_HOUR, env.QR_POLL_END_HOUR)) return;

    tickCount += 1;
    // Раз в ~10 опросов пишем короткую сводку — чтобы по логам было видно, что
    // опрос вообще жив и доходит до Quick Resto, даже если переходов не было.
    if (tickCount % 10 === 0) {
      console.log(
        `Quick Resto: опрос жив (тик ${tickCount}), на смене: ${openEmployeeIds.size ? [...openEmployeeIds].join(", ") : "никого"}, строка смены заведения: ${currentShiftRowId ?? "нет"}`,
      );
    }

    if (!employees.length || Date.now() - employeesLoadedAt > 30 * 60_000) {
      try {
        employees = await fetchEmployees();
        employeesLoadedAt = Date.now();
        console.log(`Quick Resto: список сотрудников обновлён (${employees.length}): ${employees.map((e) => `${e.name} (id=${e.id})`).join(", ")}`);
      } catch (err) {
        console.error("Quick Resto: не удалось обновить список сотрудников:", err);
        return;
      }
    }

    if (!warmedUp) {
      currentShiftRowId = openEmployeeIds.size ? QR_SESSION : null;
    }

    const events: { type: "opened" | "closed"; employee: QuickRestoEmployee; at: number }[] = [];

    for (const employee of employees) {
      let records: WorkshiftStatementRaw[];
      try {
        records = await fetchShiftRecords(employee.id);
      } catch (err) {
        console.error(`Quick Resto: ошибка получения смены сотрудника ${employee.id}:`, err);
        continue;
      }
      if (!records.length) continue;

      const prior = lastKnown.get(employee.id);

      if (warmedUp) {
        // 1) Та самая запись, что была открыта на прошлом опросе, могла
        // закрыться сама по себе (startTime тот же, endTime стал реальным) —
        // это не появится ни в какой "новой" записи, поэтому проверяем
        // отдельно, до фильтрации по startTime.
        if (prior?.isOpen) {
          const same = records.find((r) => r.startTime === prior.startTime);
          if (same && same.startTime !== same.endTime) {
            events.push({ type: "closed", employee, at: same.endTime });
          }
        }

        // 2) Любые записи новее прежней — один или несколько циклов
        // открытие/закрытие, случившихся с прошлого опроса.
        const newer = records.filter((r) => !prior || r.startTime > prior.startTime);
        for (const record of newer) {
          const isOpen = record.startTime === record.endTime;
          events.push({ type: "opened", employee, at: record.startTime });
          if (!isOpen) {
            events.push({ type: "closed", employee, at: record.endTime });
          }
        }
      }

      const last = records[records.length - 1];
      const stillOpen = last.startTime === last.endTime;
      lastKnown.set(employee.id, { startTime: last.startTime, isOpen: stillOpen });
      if (stillOpen) openEmployeeIds.add(employee.id);
      else openEmployeeIds.delete(employee.id);
    }

    if (events.length) {
      console.log(
        `Quick Resto: обнаружены переходы (${events.length}): ` +
          events
            .map((e) => `${e.type} — ${e.employee.name} @ ${new Date(e.at).toLocaleTimeString("ru-RU", { timeZone: "Europe/Moscow" })}`)
            .join("; ") +
          `; сейчас на смене: ${openEmployeeIds.size ? [...openEmployeeIds].join(", ") : "никого"}; строка смены заведения: ${currentShiftRowId ?? "нет"}`,
      );
    }

    events.sort((a, b) => a.at - b.at);
    for (const event of events) {
      if (event.type === "opened" && !currentShiftRowId) {
        currentShiftRowId = await openVenueShift(supabase, event.employee, new Date(event.at));
        console.log(`Quick Resto: строка смены заведения создана — id=${currentShiftRowId ?? "ОШИБКА, см. лог выше"}`);
        await safeNotify(onEvent, { type: "opened", employee: event.employee, at: new Date(event.at) });
      } else if (event.type === "closed" && currentShiftRowId && openEmployeeIds.size === 0) {
        const rowId = currentShiftRowId;
        currentShiftRowId = null;
        await closeVenueShift(supabase, rowId, event.employee, new Date(event.at));
        await safeNotify(onEvent, { type: "closed", employee: event.employee, at: new Date(event.at) });
      } else if (event.type === "opened") {
        console.log(`Quick Resto: открытие ${event.employee.name} проигнорировано — смена заведения уже открыта (строка ${currentShiftRowId})`);
      } else if (event.type === "closed") {
        console.log(
          `Quick Resto: закрытие ${event.employee.name} не закрывает смену заведения — ` +
            (currentShiftRowId ? `ещё открыты: ${[...openEmployeeIds].join(", ") || "—"}` : "строки смены заведения и так нет"),
        );
      }
    }

    warmedUp = true;
  }

  tick().catch((err) => console.error("Quick Resto: ошибка первого опроса:", err));
  setInterval(() => {
    tick().catch((err) => console.error("Quick Resto: ошибка опроса:", err));
  }, env.QR_POLL_INTERVAL_MS);
}

// --- Синхронизация клиентов CRM (гости) в guests — см. миграцию
// 0008_crm_customer_sync.sql и обсуждение с Никитой 11.10.2026. Переносим
// существующую базу клиентов Quick Resto (ФИО + "Идентификаторы" как номер
// карты) в наш guests — специально НЕ как phone, чтобы это не участвовало во
// входе гостя в мини-апп по телефону (это отдельная, независимая база для
// гостей, кто регистрируется сам). quickresto_customer_id — ключ upsert, так
// синхронизация идемпотентна и день за днём просто подтягивает новых/
// изменившихся клиентов, не плодя дублей.

interface CrmCustomerRaw {
  id: number;
  title?: string;
  firstName?: string;
  lastName?: string;
  middleName?: string;
  identifiers?: string;
  dateOfBirth?: string;
  deleted?: boolean;
}

const CRM_CUSTOMER_PAGE_SIZE = 150;

function crmCustomerPath(start: number) {
  return `/platform/data/crm.customer/select?start=${start}&count=${CRM_CUSTOMER_PAGE_SIZE}&businessDayOffsetInMs=43200000&timeZone=-180`;
}

async function fetchAllCrmCustomers(): Promise<CrmCustomerRaw[]> {
  const all: CrmCustomerRaw[] = [];
  for (let start = 0; ; start += CRM_CUSTOMER_PAGE_SIZE) {
    const data = await qrFetchJson<{ ds?: { object: CrmCustomerRaw }[] }>(crmCustomerPath(start));
    const page = (data.ds ?? []).map((row) => row.object);
    all.push(...page);
    if (page.length < CRM_CUSTOMER_PAGE_SIZE) break;
  }
  return all;
}

function displayNameFromCrmCustomer(c: CrmCustomerRaw): string {
  // title у Quick Resto уже собран в правильном порядке (Имя [Отчество] Фамилия) —
  // проще и надёжнее взять его, чем собирать самим из firstName/lastName/middleName.
  const title = c.title?.trim();
  if (title) return title;
  return [c.firstName, c.middleName, c.lastName].filter(Boolean).join(" ").trim() || "Без имени";
}

/**
 * Синхронизация справочника клиентов Quick Resto -> guests. Пропускает
 * удалённых (deleted=true) и записи без имени. Батчами по 500, чтобы не
 * упереться в лимит размера запроса на ~2500+ строк разом.
 */
export async function syncCrmCustomers(
  supabase: SupabaseClient,
): Promise<{ synced: number; total: number; deletedRemoved: number; deletedUnlinked: number }> {
  const customers = await fetchAllCrmCustomers();
  const rows = customers
    .filter((c) => !c.deleted)
    .map((c) => ({
      quickresto_customer_id: c.id,
      display_name: displayNameFromCrmCustomer(c),
      card_number: c.identifiers?.trim() || null,
      birth_date: c.dateOfBirth || null,
    }));

  const BATCH = 500;
  let synced = 0;
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH);
    const { error } = await supabase.from("guests").upsert(batch, { onConflict: "quickresto_customer_id" });
    if (error) {
      console.error("Quick Resto: ошибка синхронизации клиентов CRM:", error);
      continue;
    }
    synced += batch.length;
  }

  // Клиента удалили/пометили удалённым в Quick Resto (см. обсуждение с
  // Никитой 08.11.2026: "а если я удалил гостя, он исчезнет из миниаппа?")
  // — раньше такие просто пропускались (см. .filter((c) => !c.deleted)
  // выше) и навсегда оставались висеть в guests как есть. Теперь:
  // - гостей без телефона (чистое зеркало CRM Quick Resto, своей истории
  //   миксов/визитов у нас для них нет) удаляем целиком;
  // - гостей с телефоном (зарегистрировались сами или карту завёл
  //   сотрудник — есть своя история в приложении) НЕ удаляем, чтобы не
  //   потерять вкусовой квиз/историю миксов, а просто отвязываем от
  //   удалённого клиента Quick Resto — карта лояльности внутри приложения
  //   остаётся, а отметка "работает на кассе" пропадает.
  // Решение Никиты 12.11.2026: удалённые в Quick Resto карточки должны
  // исчезать и из миниаппа — удаляем гостей целиком (и помеченных deleted,
  // и тех, кого в Quick Resto уже нет совсем), независимо от телефона.
  const deletedIds = customers.filter((c) => c.deleted).map((c) => c.id);
  const aliveIds = new Set(customers.filter((c) => !c.deleted).map((c) => c.id));
  let deletedRemoved = 0;
  let deletedUnlinked = 0;
  if (customers.length > 0) {
    const { data: linked, error: linkedError } = await supabase
      .from("guests")
      .select("id, quickresto_customer_id")
      .not("quickresto_customer_id", "is", null);
    if (linkedError) {
      console.error("Quick Resto: ошибка чтения привязанных гостей:", linkedError);
    } else {
      const toRemove = ((linked ?? []) as { id: string; quickresto_customer_id: number }[])
        .filter((g) => !aliveIds.has(g.quickresto_customer_id as number))
        .map((g) => g.id as string);
      for (let i = 0; i < toRemove.length; i += 200) {
        const { data: removed, error: removeError } = await supabase
          .from("guests")
          .delete()
          .in("id", toRemove.slice(i, i + 200))
          .select("id");
        if (removeError) console.error("Quick Resto: ошибка удаления гостей:", removeError);
        else deletedRemoved += removed?.length ?? 0;
      }
    }
  }
  void deletedIds;

  return { synced, total: customers.length, deletedRemoved, deletedUnlinked };
}

const CRM_SYNC_JOB_HOUR_MSK = 9;

/** Ручная синхронизация нал/безнал за любой месяц (команда /cashsplit в index.ts). */
export function manuallySyncCashSplit(monthKey: string) {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  return syncMonthlyCashSplit(supabase, monthKey);
}

const CASH_SPLIT_SYNC_JOB_HOUR_MSK = 7;

/**
 * Планирует синхронизацию monthly_cash_split (текущий месяц) на 7:00 МСК
 * каждый день, плюс сразу при старте бота. Текущий месяц достаточно —
 * прошлые уже не меняются задним числом, кроме явного ручного пересчёта
 * (см. syncMonthlyCashSplit, можно вызвать и для любого другого месяца
 * вручную при необходимости, отдельной команды пока нет).
 */
export function scheduleDailyCashSplitSync() {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  function runOnce() {
    const now = new Date();
    const monthKey = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    return syncMonthlyCashSplit(supabase, monthKey)
      .then(({ cash, cashless }) => {
        console.log(`Quick Resto: нал/безнал за ${monthKey} — нал ${Math.round(cash)} ₽, безнал ${Math.round(cashless)} ₽`);
      })
      .catch((err) => console.error("Quick Resto: ошибка синхронизации monthly_cash_split:", err));
  }
  function scheduleNext() {
    const delay = msUntilNextMoscowHour(CASH_SPLIT_SYNC_JOB_HOUR_MSK);
    setTimeout(() => {
      runOnce().then(scheduleNext);
    }, delay);
    console.log(`Quick Resto: следующая синхронизация нал/безнал — через ${Math.round(delay / 60000)} мин (${CASH_SPLIT_SYNC_JOB_HOUR_MSK}:00 МСК)`);
  }
  runOnce().then(scheduleNext);
}

/**
 * Планирует syncCrmCustomers на 9:00 МСК каждый день (и один раз сразу при
 * старте бота — чтобы не ждать до следующего утра первого переноса базы).
 */
export function scheduleDailyCrmCustomerSync() {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  function runOnce() {
    return syncCrmCustomers(supabase)
      .then(({ synced, total, deletedRemoved, deletedUnlinked }) => {
        console.log(`Quick Resto: синхронизация клиентов CRM — ${synced}/${total}`);
        if (deletedRemoved || deletedUnlinked) {
          console.log(
            `Quick Resto: удалённые в CRM клиенты — убрано из guests: ${deletedRemoved}, отвязано (есть своя карта): ${deletedUnlinked}`,
          );
        }
      })
      .catch((err) => console.error("Quick Resto: ошибка синхронизации клиентов CRM:", err));
  }
  function scheduleNext() {
    const delay = msUntilNextMoscowHour(CRM_SYNC_JOB_HOUR_MSK);
    setTimeout(() => {
      runOnce().then(scheduleNext);
    }, delay);
    console.log(`Quick Resto: следующая синхронизация клиентов CRM — через ${Math.round(delay / 60000)} мин (${CRM_SYNC_JOB_HOUR_MSK}:00 МСК)`);
  }
  // Сразу при старте бота — чтобы не ждать до следующих 9:00 МСК первого переноса базы.
  runOnce().then(scheduleNext);
}

// --- Сверка кассы (расчёт ожидаемого движения наличных за бизнес-день) ---
// Наличная выручка (Quick Resto, финансовый отчёт) − расходы за день (expenses,
// без удалённых; считаем, что платятся из кассы) − выплаты сотрудникам (payouts).
// Начисленная ЗП (shift_payroll) показывается справочно: это долг, а не выход
// наличных, пока её не выплатили.
// --- Z-отчёты Quick Resto (front.zreport): остатки наличных по кассам ---
interface ZReportRaw {
  object?: {
    kkmTerminalName?: string;
    shiftNumber?: number;
    serverRegisterTime?: number;
    openCashInRegister?: number;
    closeCashInRegister?: number;
    closeCashInRegisterDiff?: number;
    totalCashInRegister?: number;
    totalCash?: number;
    totalReturnCash?: number;
    totalCashOut?: number;
    totalCashIn?: number;
    closingEncashment?: number;
  };
}
export interface ZReport {
  terminal: string;
  shift: number;
  at: number;
  open: number;
  close: number;
  diff: number;
  inRegister: number;
  cashSales: number;
  returns: number;
  cashOut: number;
  cashIn: number;
  encashment: number;
}
const ZREPORT_PATH = "/platform/data/front.zreport/select";
const zPath = (start: number, count: number) => `${ZREPORT_PATH}?start=${start}&count=${count}&businessDayOffsetInMs=43200000&timeZone=-180`;

/**
 * Свежие Z-отчёты. Порядок списка у Quick Resto не гарантирован: 23.12.2026 «последняя
 * страница» оказалась отчётами 2023–2024 годов (касса показывала остаток с февраля 2024).
 * Поэтому берём и первую, и последнюю страницу, склеиваем и сортируем по времени сами.
 */
async function fetchRecentZReports(): Promise<ZReport[]> {
  const PAGE = 150;
  const exists = async (i: number) => ((await qrFetchJson<{ ds?: unknown[] }>(zPath(i, 1))).ds ?? []).length > 0;
  let hi = 256;
  while (await exists(hi)) hi *= 2;
  let lo = 0;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (await exists(mid)) lo = mid;
    else hi = mid;
  }
  const total = lo + 1;
  const starts = [...new Set([0, Math.max(0, total - PAGE)])];
  const pages = await Promise.all(starts.map((st) => qrFetchJson<{ ds?: ZReportRaw[] }>(zPath(st, PAGE))));
  const seen = new Set<string>();
  return pages
    .flatMap((data) => data.ds ?? [])
    .map((r) => r.object)
    .filter((o): o is NonNullable<ZReportRaw["object"]> => Boolean(o))
    .map((o) => ({
      terminal: String(o.kkmTerminalName ?? ""),
      shift: Number(o.shiftNumber ?? 0),
      at: Number(o.serverRegisterTime ?? 0),
      open: Number(o.openCashInRegister ?? 0),
      close: Number(o.closeCashInRegister ?? 0),
      diff: Number(o.closeCashInRegisterDiff ?? 0),
      inRegister: Number(o.totalCashInRegister ?? 0),
      cashSales: Number(o.totalCash ?? 0),
      returns: Number(o.totalReturnCash ?? 0),
      cashOut: Number(o.totalCashOut ?? 0),
      cashIn: Number(o.totalCashIn ?? 0),
      encashment: Number(o.closingEncashment ?? 0),
    }))
    .filter((r) => {
      const k = `${r.terminal}|${r.shift}|${r.at}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((x, y) => x.at - y.at);
}

/**
 * Сколько наличных в кассе сейчас: по последнему Z-отчёту каждой кассы.
 * Раньше брали totalCashInRegister — он не равен остатку (23.12: показывало 89 868 ₽
 * при 193 тыс. на начало, у ФР 2 — 0). Теперь считаем сами:
 * на начало + наличные продажи + внесения − возвраты − изъятия − инкассация.
 * В details кладём все составляющие, чтобы сверить с Quick Resto.
 */
export async function fetchCashInRegister(): Promise<{ total: number; terminals: Record<string, unknown>[] }> {
  const reports = await fetchRecentZReports();
  const last = new Map<string, ZReport>();
  for (const r of reports) last.set(r.terminal, r);
  // Кассы без отчётов за последние 30 дней не считаем (старые/тестовые ФР).
  const fresh = Date.now() - 30 * 86400_000;
  for (const [k, r] of last) if (r.at < fresh) last.delete(k);
  const round = (n: number) => Math.round(n * 100) / 100;
  const terminals = [...last.values()].map((r) => {
    const amount = round(r.open + r.cashSales + r.cashIn - r.returns - r.cashOut - r.encashment);
    return {
      terminal: r.terminal,
      amount,
      shift: r.shift,
      at: new Date(r.at).toISOString(),
      open: r.open,
      sales: r.cashSales,
      cashIn: r.cashIn,
      returns: r.returns,
      cashOut: r.cashOut,
      encashment: r.encashment,
      close: r.close,
      qrInRegister: r.inRegister,
    };
  });
  return { total: round(terminals.reduce((a, t) => a + (t.amount as number), 0)), terminals };
}

/** Каждые 5 минут кладёт остаток кассы в таблицу cash_in_register — оттуда его показывает мини-апп. */
export function scheduleCashInRegisterSync() {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  const run = async () => {
    try {
      const { total, terminals } = await fetchCashInRegister();
      const { error } = await supabase.from("cash_in_register").upsert({ id: 1, amount: total, details: terminals, updated_at: new Date().toISOString() });
      if (error) console.error("Касса: ошибка записи cash_in_register:", error.message);
    } catch (err) {
      console.error("Касса: не удалось получить остаток из Quick Resto:", err);
    }
  };
  void run();
  setInterval(run, 5 * 60_000);
}

// --- Сверка кассы за бизнес-день ---
// Z-отчёты Quick Resto: остаток на начало, наличные продажи, возвраты, изъятия;
// сравнение изъятий из кассы с нашими расходами и выплатами (expenses, payouts)
// и расхождение по кассе (closeCashInRegisterDiff). Начисленная ЗП — справочно.
export async function buildCashReconText(supabase: SupabaseClient, dateIso: string): Promise<string> {
  const { sinceMs, tillMs } = businessDayRangeMs(new Date(`${dateIso}T12:00:00+03:00`));
  // Z-отчёт, закрывающий бизнес-день, регистрируется утром следующего дня (до 11:00).
  const day = (await fetchRecentZReports()).filter((r) => r.at >= sinceMs && r.at < tillMs);
  const [exp, pay, acc] = await Promise.all([
    supabase.from("expenses").select("amount").eq("date", dateIso).is("deleted_at", null),
    supabase.from("payouts").select("amount").eq("date", dateIso),
    supabase.from("shift_payroll").select("salary").eq("date", dateIso),
  ]);
  if (exp.error) throw exp.error;
  if (pay.error) throw pay.error;
  if (acc.error) throw acc.error;
  const sum = (rows: { [k: string]: unknown }[] | null, k: string) => (rows ?? []).reduce((a, r) => a + Number(r[k] ?? 0), 0);
  const expenses = sum(exp.data, "amount");
  const payouts = sum(pay.data, "amount");
  const accrued = sum(acc.data, "salary");
  const f = (n: number) => Math.round(n * 100) / 100;
  const fmt = (n: number) => f(n).toLocaleString("ru-RU");
  const signed = (n: number) => `${n >= 0 ? "+" : "−"}${fmt(Math.abs(n))}`;
  const [y, m, d] = dateIso.split("-");
  const head = `Касса за ${d}.${m}.${y}\n`;
  if (!day.length) {
    return head + "Z-отчёты Quick Resto за этот день не найдены (смена ещё не закрыта или данных нет).";
  }
  const tot = day.reduce(
    (a, r) => ({
      open: a.open + r.open,
      close: a.close + r.close,
      diff: a.diff + r.diff,
      sales: a.sales + r.cashSales,
      returns: a.returns + r.returns,
      out: a.out + r.cashOut + r.encashment,
      inn: a.inn + r.cashIn,
    }),
    { open: 0, close: 0, diff: 0, sales: 0, returns: 0, out: 0, inn: 0 },
  );
  const calculated = tot.open + tot.sales + tot.inn - tot.returns - tot.out;
  const ours = expenses + payouts;
  const outDiff = tot.out - ours;
  return (
    head +
    `Остаток на начало: ${fmt(tot.open)} ₽\n` +
    `+ Наличные продажи: ${fmt(tot.sales)} ₽\n` +
    (tot.inn ? `+ Внесено в кассу: ${fmt(tot.inn)} ₽\n` : "") +
    `− Возвраты наличными: ${fmt(tot.returns)} ₽\n` +
    `− Изъято из кассы (Quick Resto): ${fmt(tot.out)} ₽\n` +
    `= Расчётный остаток: ${fmt(calculated)} ₽\n` +
    `Фактический остаток на закрытии: ${fmt(tot.close)} ₽\n` +
    (Math.abs(tot.diff) >= 1 ? `⚠️ Расхождение кассы по Quick Resto: ${signed(tot.diff)} ₽\n` : "Расхождения по кассе нет.\n") +
    `\nИзъятия сверяем с нашими записями:\n` +
    `Расходы ${fmt(expenses)} ₽ + выплаты сотрудникам ${fmt(payouts)} ₽ = ${fmt(ours)} ₽\n` +
    (Math.abs(outDiff) >= 1
      ? `⚠️ Изъято в Quick Resto ${fmt(tot.out)} ₽, в приложении записано ${fmt(ours)} ₽ — не хватает записей на ${fmt(Math.abs(outDiff))} ₽ ${outDiff > 0 ? "(внесите расходы/выплаты)" : "(записано больше, чем изъято)"}.\n` : "Изъятия и записи в приложении совпадают.\n") +
    `\nНачислено зарплаты за день: ${fmt(accrued)} ₽ (выплачено ${fmt(payouts)} ₽).`
  );
}

/** Каждое утро в 11:15 МСК (бизнес-день закрылся в 11:00) присылает сверку кассы за прошедший день. */
export function scheduleDailyCashRecon(send: (text: string) => Promise<unknown>) {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  function scheduleNext() {
    const now = new Date();
    const msk = new Date(now.getTime() + 3 * 3600_000);
    const target = new Date(Date.UTC(msk.getUTCFullYear(), msk.getUTCMonth(), msk.getUTCDate(), 11, 15, 0));
    if (target.getTime() <= msk.getTime()) target.setUTCDate(target.getUTCDate() + 1);
    const delay = target.getTime() - msk.getTime();
    setTimeout(async () => {
      try {
        const y = new Date(Date.now() + 3 * 3600_000 - 86400000).toISOString().slice(0, 10);
        await send(await buildCashReconText(supabase, y));
      } catch (err) {
        console.error("Сверка кассы: ошибка:", err);
      }
      scheduleNext();
    }, delay);
    console.log(`Сверка кассы: следующая — через ${Math.round(delay / 60000)} мин (11:15 МСК)`);
  }
  scheduleNext();
}

// --- Штраф за незакрытую зону (запрос Никиты 26.11.2026) ---
// В 10:00 МСК смотрим смены прошлого бизнес-дня: зона (бар/кальяны) открыта, но не
// закрыта — предлагаем штраф 500 ₽ тому, кто её открыл (late_proposals, kind =
// 'unclosed'). Первый раз за двухнедельный табель — предупреждение (0 ₽), как в
// первом блоке штрафной сетки. Руководитель применяет или отклоняет в «Штрафах».
const UNCLOSED_ZONE_FINE = 500;
const ZONE_LABELS: Record<string, string> = { bar: "Бар", hookah: "Кальяны" };

/** Начало двухнедельного табеля (11–24 / 25–10) для даты YYYY-MM-DD. */
function payrollPeriodStart(dateIso: string): string {
  const [y, m, d] = dateIso.split("-").map(Number);
  const pad = (n: number) => String(n).padStart(2, "0");
  if (d >= 11 && d <= 24) return `${y}-${pad(m)}-11`;
  if (d >= 25) return `${y}-${pad(m)}-25`;
  const prev = new Date(Date.UTC(y, m - 2, 25));
  return `${prev.getUTCFullYear()}-${pad(prev.getUTCMonth() + 1)}-25`;
}

export async function proposeUnclosedZoneFines(supabase: SupabaseClient, dateIso: string): Promise<string[]> {
  const { sinceMs, tillMs } = businessDayRangeMs(new Date(`${dateIso}T12:00:00+03:00`));
  const { data: shifts, error } = await supabase
    .from("shifts")
    .select("id, bar_opened_at, bar_closed_at, bar_opened_by, hookah_opened_at, hookah_closed_at, hookah_opened_by")
    .gte("created_at", new Date(sinceMs).toISOString())
    .lt("created_at", new Date(tillMs).toISOString());
  if (error) throw error;
  const lines: string[] = [];
  for (const sh of shifts ?? []) {
    for (const zone of ["bar", "hookah"] as const) {
      const opened = sh[`${zone}_opened_at`];
      const closed = sh[`${zone}_closed_at`];
      const staffId = sh[`${zone}_opened_by`] as string | null;
      if (!opened || closed || !staffId) continue;
      const { data: earlier } = await supabase
        .from("late_proposals")
        .select("id")
        .eq("staff_id", staffId)
        .eq("kind", "unclosed")
        .gte("date", payrollPeriodStart(dateIso))
        .lt("date", dateIso)
        .neq("status", "dismissed")
        .limit(1);
      const first = !earlier?.length;
      const name = await fetchStaffName(supabase, staffId);
      const [y, m, d] = dateIso.split("-");
      const reason = first
        ? `Предупреждение (первый раз за табель, по сетке было бы ${UNCLOSED_ZONE_FINE} ₽): не закрыта зона «${ZONE_LABELS[zone]}» за ${d}.${m}.${y}`
        : `Не закрыта зона «${ZONE_LABELS[zone]}» за ${d}.${m}.${y}`;
      const { error: insErr } = await supabase.from("late_proposals").upsert(
        { staff_id: staffId, date: dateIso, kind: "unclosed", role: zone, arrived_at: new Date().toISOString(), amount: first ? 0 : UNCLOSED_ZONE_FINE, reason, status: "pending" },
        { onConflict: "staff_id,date,kind", ignoreDuplicates: true },
      );
      if (insErr) {
        console.error("Незакрытая зона: не удалось записать предложение штрафа:", insErr.message);
        continue;
      }
      lines.push(`• ${ZONE_LABELS[zone]} — ${name}: ${first ? "предупреждение" : `${UNCLOSED_ZONE_FINE} ₽`}`);
    }
  }
  return lines;
}

/** Каждый день в 10:00 МСК — проверка незакрытых зон за прошедший бизнес-день. */
export function scheduleUnclosedZoneCheck(send: (text: string) => Promise<unknown>) {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  function scheduleNext() {
    const msk = new Date(Date.now() + 3 * 3600_000);
    const target = new Date(Date.UTC(msk.getUTCFullYear(), msk.getUTCMonth(), msk.getUTCDate(), 10, 0, 0));
    if (target.getTime() <= msk.getTime()) target.setUTCDate(target.getUTCDate() + 1);
    const delay = target.getTime() - msk.getTime();
    setTimeout(async () => {
      try {
        // В 10:00 ещё идёт вчерашний бизнес-день (до 11:00) — он и проверяется.
        const day = new Date(Date.now() + 3 * 3600_000 - 86400000).toISOString().slice(0, 10);
        const lines = await proposeUnclosedZoneFines(supabase, day);
        if (lines.length) {
          const [y, m, d] = day.split("-");
          await send(`⚠️ Не закрыты зоны за ${d}.${m}.${y} — предложены штрафы:\n${lines.join("\n")}\n\nПрименить или отклонить: «Руководитель» → «Штрафы».`);
        }
      } catch (err) {
        console.error("Незакрытые зоны: ошибка проверки:", err);
      }
      scheduleNext();
    }, delay);
  }
  scheduleNext();
}

// --- Недельный штраф за невыполненные тех. задачи (запрос Никиты 29.11.2026) ---
// Понедельник 11:30 МСК: за прошедшую неделю (пн–вс) каждая тех. задача
// (tech_tasks), не отмеченная выполненной (cleaning_log: done_at сотрудника или
// approved_at руководителя) — автоматический штраф 500 ₽ тому, кто в тот день
// стоял в графике на эту роль. Повторный запуск не дублирует (метка в причине).
const TECH_FINE = 500;
const TECH_ROLE_TO_WORK: Record<string, WorkRole> = { "Бар": "bar", "Кальянный мастер": "hookah", "Кухня": "kitchen", "Уборщица": "cleaning" };

function addDaysIso(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const dayNum = (iso: string) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86400000);

export async function fineUndoneTechTasks(supabase: SupabaseClient, mondayIso: string): Promise<string[]> {
  const sundayIso = addDaysIso(mondayIso, 6);
  const [tasksRes, logRes, schedRes] = await Promise.all([
    supabase.from("tech_tasks").select("id, role, title, start_date, every_days").eq("active", true),
    supabase.from("cleaning_log").select("role, task, log_date, done_at, done_by, approved_at").gte("log_date", mondayIso).lte("log_date", sundayIso),
    supabase.from("schedule_entries").select("staff_id, role, date").gte("date", mondayIso).lte("date", sundayIso),
  ]);
  if (tasksRes.error) throw tasksRes.error;
  if (logRes.error) throw logRes.error;
  if (schedRes.error) throw schedRes.error;
  const done = new Set(
    ((logRes.data ?? []) as Record<string, any>[]).filter((r) => (r.done_by && r.done_at) || r.approved_at).map((r) => `${String(r.log_date).slice(0, 10)}|${r.role}|${r.task}`),
  );
  const lines: string[] = [];
  for (const t of (tasksRes.data ?? []) as Record<string, any>[]) {
    const workRole = TECH_ROLE_TO_WORK[t.role as string];
    for (let i = 0; i < 7; i++) {
      const day = addDaysIso(mondayIso, i);
      const diff = dayNum(day) - dayNum(String(t.start_date).slice(0, 10));
      const occurs = diff >= 0 && (t.every_days > 0 ? diff % t.every_days === 0 : diff === 0);
      if (!occurs || done.has(`${day}|${t.role}|${t.title}`)) continue;
      // Если задача выполнена в другой день этой недели (перенос) — тоже не штрафуем:
      // отметка ставится на исходную дату, так что проверка выше это уже учитывает.
      const staffId = ((schedRes.data ?? []) as Record<string, any>[]).find((e) => String(e.date).slice(0, 10) === day && e.role === workRole)?.staff_id as string | undefined;
      if (!staffId) continue; // в графике никого — штрафовать некого
      const tag = `[tech:${t.id}:${day}]`;
      const { data: existing } = await supabase.from("adjustments").select("id").eq("staff_id", staffId).like("reason", `%${tag}%`).limit(1);
      if (existing?.length) continue;
      const [, mm, dd] = day.split("-");
      // Не штраф сразу, а предложение: руководитель применяет или отклоняет в «Штрафах»
      // (фидбек Никиты 14.12.2026). kind уникален для задачи и дня — несколько задач в день не конфликтуют.
      const { data: inserted, error } = await supabase
        .from("late_proposals")
        .upsert(
          {
            staff_id: staffId,
            date: day,
            kind: `tech:${t.id}`,
            role: workRole ?? String(t.role),
            arrived_at: new Date().toISOString(),
            amount: TECH_FINE,
            reason: `Не выполнена тех. задача за неделю: «${t.title}» (${dd}.${mm}) ${tag}`,
            status: "pending",
          },
          { onConflict: "staff_id,date,kind", ignoreDuplicates: true },
        )
        .select("id");
      if (error) {
        console.error("Тех. задачи: не удалось записать предложение штрафа:", error.message);
        continue;
      }
      if (!inserted?.length) continue; // уже предлагали
      lines.push(`• ${await fetchStaffName(supabase, staffId)} — «${t.title}» (${dd}.${mm}): ${TECH_FINE} ₽`);
    }
  }
  return lines;
}

/** Каждый понедельник в 11:30 МСК — штрафы за невыполненные тех. задачи прошлой недели. */
export function scheduleWeeklyTechFines(send: (text: string) => Promise<unknown>) {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  function scheduleNext() {
    const msk = new Date(Date.now() + 3 * 3600_000);
    const target = new Date(Date.UTC(msk.getUTCFullYear(), msk.getUTCMonth(), msk.getUTCDate(), 11, 30, 0));
    const toMonday = (8 - target.getUTCDay()) % 7; // 1 = понедельник
    target.setUTCDate(target.getUTCDate() + toMonday);
    if (target.getTime() <= msk.getTime()) target.setUTCDate(target.getUTCDate() + 7);
    const delay = target.getTime() - msk.getTime();
    setTimeout(async () => {
      try {
        const todayMsk = new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
        const lastMonday = addDaysIso(todayMsk, -7);
        const lines = await fineUndoneTechTasks(supabase, lastMonday);
        const [, m1, d1] = lastMonday.split("-");
        const [, m2, d2] = addDaysIso(lastMonday, 6).split("-");
        await send(
          lines.length
            ? `🧽 Невыполненные тех. задачи за ${d1}.${m1}–${d2}.${m2} — предложены штрафы:\n${lines.join("\n")}\n\nПрименить или отклонить: «Руководитель» → «Штрафы» → «Предложены штрафы».`
            : `🧽 Тех. задачи за ${d1}.${m1}–${d2}.${m2}: всё выполнено, штрафов нет.`,
        );
      } catch (err) {
        console.error("Тех. задачи: ошибка недельной проверки:", err);
      }
      scheduleNext();
    }, delay);
    console.log(`Тех. задачи: недельная проверка через ${Math.round(delay / 3600000)} ч (пн 11:30 МСК)`);
  }
  scheduleNext();
}

// --- Напоминание: отметился «на месте», но зону не открыл (01.12.2026) ---
// Каждые 10 минут: приход бара/кальянов сегодня старше 30 минут, а зона этим
// сотрудником не открыта — одно сообщение в чат за день на человека.
export function watchArrivalWithoutOpen(send: (text: string) => Promise<unknown>) {
  const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  const notified = new Set<string>();
  const tick = async () => {
    try {
      const now = Date.now();
      const bizDate = new Date(now + 3 * 3600_000 - 11 * 3600_000).toISOString().slice(0, 10);
      const { data: arrivals, error } = await supabase
        .from("staff_arrivals")
        .select("staff_id, role, opened_at")
        .eq("date", bizDate)
        .in("role", ["bar", "hookah"]);
      if (error) return console.error("Напоминание об открытии: ошибка чтения прихода:", error.message);
      const { sinceMs } = businessDayRangeMs(new Date(`${bizDate}T12:00:00+03:00`));
      const { data: shifts } = await supabase
        .from("shifts")
        .select("bar_opened_by, hookah_opened_by")
        .gte("created_at", new Date(sinceMs).toISOString());
      const openers = new Set<string>();
      for (const sh of (shifts ?? []) as Record<string, any>[]) {
        if (sh.bar_opened_by) openers.add(sh.bar_opened_by);
        if (sh.hookah_opened_by) openers.add(sh.hookah_opened_by);
      }
      for (const a of (arrivals ?? []) as { staff_id: string; role: string; opened_at: string }[]) {
        const key = `${bizDate}|${a.staff_id}`;
        if (notified.has(key) || openers.has(a.staff_id)) continue;
        if (now - Date.parse(a.opened_at) < 30 * 60_000) continue;
        notified.add(key);
        const name = await fetchStaffName(supabase, a.staff_id);
        const at = new Date(a.opened_at).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Moscow" });
        await send(`⚠️ ${name} отметился «на месте» в ${at}, но зону «${a.role === "bar" ? "Бар" : "Кальяны"}» так и не открыл. Нужно отметить чек-лист и нажать «Открыть смену» в приложении.`);
      }
    } catch (err) {
      console.error("Напоминание об открытии: ошибка:", err);
    }
  };
  setInterval(tick, 10 * 60_000);
  void tick();
}
