import crypto from 'crypto';
import express, { Request, Response } from 'express';
import { MAX_SEATS, clampSeats, safeEqual } from './accounts';
import { BillingError, PaidPlan, applyPayment, isPaidPlan, upgradable } from './billing';

/**
 * Web upgrade portal. Nothing is sold until its settings are in the environment:
 *   PRICE_MONTHLY, PRICE_LIFETIME, PRICE_CURRENCY           e.g. 4.99, 49.00, NZD
 *   PAYPAL_CLIENT_ID, PAYPAL_SECRET, PAYPAL_ENV             sandbox unless PAYPAL_ENV=live
 *   BTCPAY_URL, BTCPAY_STORE_ID, BTCPAY_API_KEY, BTCPAY_WEBHOOK_SECRET
 *   PUBLIC_URL                                              default https://proxnode.co.nz
 * A monthly purchase is one payment for 35 days; it does not renew by itself.
 */
const env = (name: string) => String(process.env[name] ?? '').trim();
const publicUrl = () => (env('PUBLIC_URL') || 'https://proxnode.co.nz').replace(/\/+$/, '');
const price = (plan: PaidPlan) => env(plan === 'MONTHLY' ? 'PRICE_MONTHLY' : 'PRICE_LIFETIME');
const currency = () => env('PRICE_CURRENCY').toUpperCase();
const pricesSet = () => Boolean(currency()) && Number(price('MONTHLY')) > 0 && Number(price('LIFETIME')) > 0;
const paypalReady = () => pricesSet() && Boolean(env('PAYPAL_CLIENT_ID') && env('PAYPAL_SECRET'));
const btcpayReady = () =>
  pricesSet() && Boolean(env('BTCPAY_URL') && env('BTCPAY_STORE_ID') && env('BTCPAY_API_KEY') && env('BTCPAY_WEBHOOK_SECRET'));

/** Prices are per seat. Whole cents, so that 3 x 4.99 is not a hair above 14.97. */
const totalCents = (plan: PaidPlan, seats: number) => Math.round(Number(price(plan)) * 100) * seats;
const total = (plan: PaidPlan, seats: number) => (totalCents(plan, seats) / 100).toFixed(2);

/** The amount a provider reports must cover every seat, in our currency. */
const paidEnough = (plan: PaidPlan, seats: number, value: unknown, code: unknown) =>
  pricesSet() && String(code).toUpperCase() === currency() && Math.round(Number(value) * 100) >= totalCents(plan, seats);

const planName = (plan: PaidPlan) => (plan === 'MONTHLY' ? 'T2 PRO' : 'T3 LIFETIME');

async function call(url: string, init: RequestInit): Promise<any> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

const paypalBase = () => (env('PAYPAL_ENV') === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com');

async function paypal(path: string, body: object): Promise<any> {
  const basic = Buffer.from(`${env('PAYPAL_CLIENT_ID')}:${env('PAYPAL_SECRET')}`).toString('base64');
  const { access_token } = await call(`${paypalBase()}/v1/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  return call(`${paypalBase()}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const btcpay = (path: string, body?: object) =>
  call(`${env('BTCPAY_URL').replace(/\/+$/, '')}/api/v1/stores/${encodeURIComponent(env('BTCPAY_STORE_ID'))}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `token ${env('BTCPAY_API_KEY')}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const page = (body: string) => `<!doctype html><html><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/><title>ProxChat Pro</title>
<style>
*{box-sizing:border-box;font-family:system-ui,sans-serif}
body{background:#000;color:#fff;max-width:440px;margin:auto;padding:20px}
.card{background:#111;border:1px solid #27272a;border-radius:12px;padding:16px;margin-bottom:16px}
select,input[type=text]{background:#18181b;border:1px solid #3f3f46;color:#fff;padding:12px;border-radius:8px;width:100%;margin-bottom:10px;font-size:16px}
label{display:block;border:1px solid #3f3f46;border-radius:8px;padding:12px;margin-bottom:10px}
button{background:#2563eb;color:#fff;border:0;border-radius:8px;padding:13px;font-weight:600;width:100%;margin-bottom:8px;font-size:15px}
button:disabled{background:#374151;color:#9ca3af}
.meta{color:#a1a1aa;font-size:13px}
#msg{min-height:18px;color:#fcd34d;font-size:14px}
a{color:#60a5fa}
</style></head><body><h2>ProxChat Upgrade</h2>${body}</body></html>`;

function portal() {
  const label = (plan: PaidPlan) => (pricesSet() ? `${esc(currency())} ${esc(price(plan))}` : 'price not set');
  const option = (plan: PaidPlan, title: string, note: string) =>
    `<label><input type="radio" name="plan" value="${plan}"${plan === 'MONTHLY' ? ' checked' : ''}/>
    <b>${title}</b><div class="meta">${label(plan)} per device · ${note}</div></label>`;
  const seatOptions = Array.from({ length: MAX_SEATS }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join('');
  return page(`
<div class="card"><form method="post" action="/upgrade/checkout">
  <input type="text" name="accountId" placeholder="Account ID (PX-XXXXXX)" required autocapitalize="characters"/>
  ${option('MONTHLY', 'T2 PRO', 'one payment for 35 days, no automatic renewal')}
  ${option('LIFETIME', 'T3 LIFETIME', 'one payment')}
  <label>Concurrent Devices (1–8) <select name="seats" id="seats">${seatOptions}</select>
  <div class="meta" id="total"></div></label>
  <button name="provider" value="paypal"${paypalReady() ? '' : ' disabled'}>Pay with PayPal</button>
  <button name="provider" value="btcpay"${btcpayReady() ? '' : ' disabled'}>Pay with Bitcoin / Lightning</button>
  <div class="meta">PayPal: ${paypalReady() ? (env('PAYPAL_ENV') === 'live' ? 'ready' : 'TEST MODE (sandbox)') : 'not configured yet'}
  · Bitcoin: ${btcpayReady() ? 'ready' : 'not configured yet'}</div>
</form></div>
<div class="card"><h3>Redeem a voucher</h3><form id="vf">
  <input type="text" id="va" placeholder="Account ID (PX-XXXXXX)" required autocapitalize="characters"/>
  <input type="text" id="vc" placeholder="VCH-XXXX-XXXX" required autocapitalize="characters"/>
  <button>Redeem</button><div id="msg"></div>
</form></div>
<script>
var cents = ${JSON.stringify(pricesSet() ? { MONTHLY: totalCents('MONTHLY', 1), LIFETIME: totalCents('LIFETIME', 1) } : null)};
var currency = '${currency().replace(/[^A-Z]/g, '')}';
function showTotal() {
  if (!cents) return;
  var plan = document.querySelector('input[name=plan]:checked').value;
  var seats = Number(document.getElementById('seats').value);
  document.getElementById('total').textContent = 'Total: ' + currency + ' ' + (cents[plan] * seats / 100).toFixed(2);
}
document.getElementById('seats').form.addEventListener('change', showTotal);
showTotal();
document.getElementById('vf').addEventListener('submit', function (e) {
  e.preventDefault();
  var msg = document.getElementById('msg');
  msg.textContent = 'Checking...';
  fetch('/auth/redeem-voucher', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId: document.getElementById('va').value, code: document.getElementById('vc').value })
  }).then(function (r) { return r.json(); }).then(function (d) {
    msg.textContent = d.ok ? d.accountId + ' is now ' + (d.planType === 'MONTHLY' ? 'T2 PRO' : 'T3 LIFETIME') + '. Open the app while online.' : d.error;
  }).catch(function () { msg.textContent = 'Could not reach the server'; });
});
</script>`);
}

const message = (res: Response, status: number, text: string) =>
  res.status(status).type('html').send(page(`<div class="card"><p>${esc(text)}</p><a href="/upgrade">Back</a></div>`));

const failure = (res: Response, err: unknown) => {
  if (err instanceof BillingError) return message(res, err.status, err.message);
  console.error('Payment request failed:', err);
  return message(res, 502, 'The payment could not be processed. Try again, or contact support if you were charged.');
};

export function registerUpgradeRoutes(app: express.Express) {
  app.get('/upgrade', (_req, res) => res.type('html').send(portal()));

  app.post('/upgrade/checkout', express.urlencoded({ extended: false }), async (req, res) => {
    try {
      const plan = req.body?.plan;
      const provider = String(req.body?.provider ?? '');
      if (!isPaidPlan(plan)) throw new BillingError(400, 'Choose a plan');
      const seats = clampSeats(req.body?.seats);
      const { accountId } = upgradable(String(req.body?.accountId ?? '')).account!;
      const description = `ProxChat ${planName(plan)} x${seats} for ${accountId}`;
      if (provider === 'paypal' && paypalReady()) {
        const order = await paypal('/v2/checkout/orders', {
          intent: 'CAPTURE',
          purchase_units: [{ custom_id: `${accountId}|${plan}|${seats}`, description, amount: { currency_code: currency(), value: total(plan, seats) } }],
          application_context: {
            user_action: 'PAY_NOW',
            shipping_preference: 'NO_SHIPPING',
            return_url: `${publicUrl()}/upgrade/paypal/return`,
            cancel_url: `${publicUrl()}/upgrade`,
          },
        });
        const approve = order.links?.find((l: { rel: string }) => l.rel === 'approve' || l.rel === 'payer-action');
        if (!approve) throw new Error('PayPal order has no approval link');
        return res.redirect(303, approve.href);
      }
      if (provider === 'btcpay' && btcpayReady()) {
        const invoice = await btcpay('/invoices', {
          amount: total(plan, seats),
          currency: currency(),
          metadata: { accountId, plan, seats, itemDesc: description },
          checkout: { redirectURL: `${publicUrl()}/upgrade` },
        });
        return res.redirect(303, invoice.checkoutLink);
      }
      throw new BillingError(503, 'That payment method is not configured yet');
    } catch (err) {
      return failure(res, err);
    }
  });

  /** The buyer approved: the money moves only now, with the capture. */
  app.get('/upgrade/paypal/return', async (req, res) => {
    try {
      const orderId = String(req.query.token ?? '');
      if (!paypalReady() || !/^[A-Z0-9]{8,32}$/i.test(orderId)) throw new BillingError(400, 'Unknown payment');
      const order = await paypal(`/v2/checkout/orders/${orderId}/capture`, {});
      const unit = order.purchase_units?.[0];
      const capture = unit?.payments?.captures?.[0];
      if (capture?.status !== 'COMPLETED') {
        return message(res, 202, `PayPal has not completed this payment yet. Keep order ${orderId} and contact support.`);
      }
      const [accountId, plan, count] = String(capture.custom_id ?? unit.custom_id ?? '').split('|');
      const seats = clampSeats(count);
      // PayPal and card money can be charged back: the escrow key waits.
      if (!isPaidPlan(plan) || !paidEnough(plan, seats, capture.amount?.value, capture.amount?.currency_code) ||
          !applyPayment(`paypal:${capture.id}`, accountId, plan, seats, true)) {
        return message(res, 409, `Payment received but not applied. Keep order ${orderId} and contact support.`);
      }
      const hold = plan === 'LIFETIME' ? ' Your Perpetual Escrow Key unlocks after a 14-day clearing period.' : '';
      return message(res, 200, `Thank you. ${accountId} is now ${planName(plan)} with ${seats} device(s). Open the app while online.${hold}`);
    } catch (err) {
      return failure(res, err);
    }
  });

  app.post('/upgrade/btcpay/webhook', async (req: Request, res: Response) => {
    if (!env('BTCPAY_WEBHOOK_SECRET')) return res.status(503).json({ error: 'BTCPAY_WEBHOOK_SECRET is not set' });
    const raw = (req as Request & { rawBody?: Buffer }).rawBody;
    const expected = `sha256=${crypto.createHmac('sha256', env('BTCPAY_WEBHOOK_SECRET')).update(raw ?? '').digest('hex')}`;
    if (!raw || !safeEqual(String(req.headers['btcpay-sig'] ?? ''), expected)) {
      return res.status(401).json({ error: 'Bad signature' });
    }
    if (req.body?.type !== 'InvoiceSettled') return res.json({ ok: true, ignored: true });
    // 503 makes BTCPay deliver again once the settings are complete.
    if (!btcpayReady()) return res.status(503).json({ error: 'BTCPay API settings are incomplete' });
    try {
      // Plan and amount are read from the invoice itself, not from the notification.
      const invoice = await btcpay(`/invoices/${encodeURIComponent(String(req.body.invoiceId ?? ''))}`);
      const { accountId, plan } = invoice.metadata ?? {};
      const seats = clampSeats(invoice.metadata?.seats);
      if (invoice.status !== 'Settled' || typeof accountId !== 'string' || !isPaidPlan(plan) ||
          !paidEnough(plan, seats, invoice.amount, invoice.currency)) {
        return res.json({ ok: true, ignored: true });
      }
      return res.json({ ok: true, applied: applyPayment(`btcpay:${invoice.id}`, accountId, plan, seats, false) });
    } catch (err) {
      console.error('BTCPay webhook failed:', err);
      return res.status(502).json({ error: 'Try again' });
    }
  });
}
