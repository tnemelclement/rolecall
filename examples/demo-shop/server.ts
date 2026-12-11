/**
 * Demo shop for Rolecall: a catalogue, an order form, confirmation emails, and a merchant
 * back-office (login by emailed code, order status, invoice upload). Zero dependencies, data in
 * memory: every restart is a clean slate, which is what a test environment should be.
 *
 * Two bugs are planted on purpose, to see whether the testers find them:
 * - a quantity of 0 is accepted and gives a 0.00 EUR order;
 * - the shipping email links to the tracking page without its token (access denied).
 *   FIX_TRACKING_LINK=1 fixes it: the link carries the token, and a link without one asks for
 *   the order's email address (so the emails already sent work too).
 *
 * Test-only routes: POST /__test/reset, /__test/snapshot (state as JSON) and /__test/restore.
 */
import { randomBytes, randomInt } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { connect } from 'node:net'

const PORT = Number(process.env.PORT ?? 3000)
const BASE_URL = process.env.BASE_URL ?? `http://localhost:${PORT}`
const SMTP_HOST = process.env.SMTP_HOST ?? 'localhost'
const SMTP_PORT = Number(process.env.SMTP_PORT ?? 1025)
const MERCHANT_EMAIL = process.env.MERCHANT_EMAIL ?? 'merchant@testers.local'
const FIX_TRACKING_LINK = process.env.FIX_TRACKING_LINK === '1'
/** 0 turns off the planted browser errors: a console.error and a 500 on the product page. */
const BROWSER_ERRORS = process.env.BROWSER_ERRORS !== '0'
// Served in https (target.serveHttps): a __Host- cookie, Secure, as in production.
const SESSION = BASE_URL.startsWith('https:') ? '__Host-session' : 'session'
const SECURE = BASE_URL.startsWith('https:') ? '; Secure' : ''

type Product = { id: string; name: string; price: number; blurb: string }
type Status = 'new' | 'preparing' | 'shipped'
type Order = {
  id: number
  token: string
  product: Product
  quantity: number
  name: string
  email: string
  address: string
  status: Status
  invoice?: { name: string; type: string; data: Buffer }
  createdAt: Date
}

const products: Product[] = [
  { id: 'mug', name: 'Stoneware mug', price: 1800, blurb: 'Hand-glazed, 350 ml, dishwasher safe.' },
  { id: 'tote', name: 'Linen tote bag', price: 2500, blurb: 'Washed linen, inside pocket.' },
  { id: 'spoon', name: 'Olive wood spoon', price: 1200, blurb: 'Carved from a single piece.' },
]
const orders: Order[] = []
const loginCodes = new Map<string, string>()
const sessions = new Set<string>()
const statusLabel: Record<Status, string> = {
  new: 'Received',
  preparing: 'In preparation',
  shipped: 'Shipped',
}

const euros = (cents: number) => `${(cents / 100).toFixed(2)} EUR`
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** Minimal SMTP client, enough for Mailpit (no auth, no TLS). */
function sendMail(to: string, subject: string, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect(SMTP_PORT, SMTP_HOST)
    const steps = [
      'EHLO shop',
      `MAIL FROM:<shop@demo-shop.test>`,
      `RCPT TO:<${to}>`,
      'DATA',
      `From: Demo Shop <shop@demo-shop.test>\r\nTo: <${to}>\r\nSubject: ${subject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text.replace(/^\./gm, '..')}\r\n.`,
      'QUIT',
    ]
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      // Wait for the final line of the reply ("250 ok", not "250-continuation").
      const last = buffer.trimEnd().split('\r\n').pop() ?? ''
      if (!buffer.endsWith('\r\n') || !/^\d{3} /.test(last)) return
      const code = Number(last.slice(0, 3))
      buffer = ''
      if (code >= 400) return reject(new Error(`SMTP error ${code}`))
      const next = steps.shift()
      if (next) socket.write(`${next}\r\n`)
      else socket.end()
    })
    socket.on('end', () => resolve())
    socket.on('error', reject)
  })
}

function page(title: string, body: string, admin = false): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Demo Shop</title><style>
body{font-family:system-ui,sans-serif;max-width:760px;margin:0 auto;padding:16px;color:#222;background:#fafaf7}
header{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #ddd;margin-bottom:16px}
a{color:#7a3e00}.card{background:#fff;border:1px solid #e4e2dc;border-radius:8px;padding:16px;margin:12px 0}
label{display:block;margin:10px 0 4px}input,select,textarea{font:inherit;padding:6px;width:100%;box-sizing:border-box}
button{font:inherit;padding:8px 16px;margin-top:12px;background:#7a3e00;color:#fff;border:0;border-radius:6px;cursor:pointer}
table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:6px;border-bottom:1px solid #eee}
.error{color:#b00020}.badge{background:#efe6da;padding:2px 8px;border-radius:10px}
</style></head><body><header><h2><a href="${admin ? '/admin' : '/'}">Demo Shop${admin ? ' · Back-office' : ''}</a></h2>
${admin ? '<a href="/admin/logout">Log out</a>' : '<a href="/admin">Merchant area</a>'}</header>
<h1>${esc(title)}</h1>${body}</body></html>`
}

async function form(req: IncomingMessage): Promise<FormData> {
  const request = new Request('http://local', {
    method: 'POST',
    headers: req.headers as Record<string, string>,
    body: req as unknown as ReadableStream,
    duplex: 'half',
  } as RequestInit)
  return request.formData()
}

function cookie(req: IncomingMessage, name: string): string | undefined {
  return req.headers.cookie?.match(new RegExp(`(?:^|; )${name}=([^;]+)`))?.[1]
}

const redirect = (res: ServerResponse, to: string, headers: Record<string, string> = {}) =>
  res.writeHead(303, { location: to, ...headers }).end()
const html = (res: ServerResponse, body: string, status = 200) =>
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }).end(body)

async function shop(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (req.method === 'GET' && url.pathname === '/') {
    const list = products
      .map(
        (p) =>
          `<div class="card"><h3>${esc(p.name)}</h3><p>${esc(p.blurb)}</p><p><strong>${euros(p.price)}</strong></p><a href="/product/${p.id}">View and order</a></div>`,
      )
      .join('')
    html(res, page('Our products', list))
    return true
  }
  const productMatch = url.pathname.match(/^\/product\/([a-z]+)$/)
  if (req.method === 'GET' && productMatch) {
    const p = products.find((x) => x.id === productMatch[1])
    if (!p) return false
    html(
      res,
      page(
        p.name,
        `<div class="card"><p>${esc(p.blurb)}</p><p><strong>${euros(p.price)}</strong></p>
<form method="post" action="/order"><input type="hidden" name="product" value="${p.id}">
<label for="quantity">Quantity</label><input id="quantity" name="quantity" type="number" value="1">
<label for="name">Full name</label><input id="name" name="name" required>
<label for="email">Email</label><input id="email" name="email" type="email" required>
<label for="address">Delivery address</label><textarea id="address" name="address" rows="3" required></textarea>
<button type="submit">Place order</button></form></div>
<div class="card" id="related" hidden></div>${
          BROWSER_ERRORS
            ? `<script>
console.error('Stock widget: could not read the stock level of ${p.id}')
fetch('/api/recommendations?product=${p.id}').then((r) => {
  if (!r.ok) throw new Error('recommendations: HTTP ' + r.status)
})
</script>`
            : ''
        }`,
      ),
    )
    return true
  }
  // Planted: the recommendations service is down (BROWSER_ERRORS=0 to turn it off).
  if (req.method === 'GET' && url.pathname === '/api/recommendations') {
    res.writeHead(BROWSER_ERRORS ? 500 : 200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(BROWSER_ERRORS ? { error: 'recommendation engine unavailable' } : []))
    return true
  }
  if (req.method === 'POST' && url.pathname === '/order') {
    const data = await form(req)
    const product = products.find((p) => p.id === data.get('product'))
    const quantity = Number(data.get('quantity'))
    const name = String(data.get('name') ?? '').trim()
    const email = String(data.get('email') ?? '').trim()
    const address = String(data.get('address') ?? '').trim()
    // Planted bug: quantity 0 passes (the check should be quantity >= 1).
    if (!product || !Number.isInteger(quantity) || quantity < 0 || !name || !email || !address) {
      html(
        res,
        page(
          'Order',
          '<p class="error">Please fill in every field.</p><a href="javascript:history.back()">Back</a>',
        ),
        400,
      )
      return true
    }
    const order: Order = {
      id: 1000 + orders.length + 1,
      token: randomBytes(8).toString('hex'),
      product,
      quantity,
      name,
      email,
      address,
      status: 'new',
      createdAt: new Date(),
    }
    orders.push(order)
    const link = `${BASE_URL}/orders/${order.id}?token=${order.token}`
    await sendMail(
      email,
      `Order #${order.id} confirmed`,
      `Hello ${name},\n\nThank you for your order #${order.id}: ${quantity} x ${product.name}, total ${euros(product.price * quantity)}.\n\nFollow it here: ${link}\n\nDemo Shop`,
    )
    redirect(res, `/orders/${order.id}?token=${order.token}&placed=1`)
    return true
  }
  const orderMatch = url.pathname.match(/^\/orders\/(\d+)(\/invoice)?$/)
  if (req.method === 'GET' && orderMatch) {
    const order = orders.find((o) => o.id === Number(orderMatch[1]))
    // The fix: a link without its token asks for the order's email address.
    if (FIX_TRACKING_LINK && order && !orderMatch[2] && !url.searchParams.has('token')) {
      const email = url.searchParams.get('email')?.trim().toLowerCase()
      if (email && email === order.email.toLowerCase()) {
        redirect(res, `/orders/${order.id}?token=${order.token}`)
        return true
      }
      html(
        res,
        page(
          `Order #${order.id}`,
          `${email ? '<p class="error">This is not the email address of this order.</p>' : ''}<div class="card"><form method="get" action="/orders/${order.id}">
<label for="email">To see your order, enter the email address you ordered with</label>
<input id="email" name="email" type="email" required><button type="submit">See my order</button></form></div>`,
        ),
      )
      return true
    }
    if (!order || url.searchParams.get('token') !== order.token) {
      html(
        res,
        page('Access denied', '<p class="error">This order link is invalid or incomplete.</p>'),
        403,
      )
      return true
    }
    if (orderMatch[2]) {
      if (!order.invoice) return false
      res
        .writeHead(200, {
          'content-type': order.invoice.type,
          'content-disposition': `inline; filename="${order.invoice.name}"`,
        })
        .end(order.invoice.data)
      return true
    }
    const invoice = order.invoice
      ? `<p><a href="/orders/${order.id}/invoice?token=${order.token}">Download your invoice (${esc(order.invoice.name)})</a></p>`
      : ''
    html(
      res,
      page(
        `Order #${order.id}`,
        `${url.searchParams.has('placed') ? '<p><strong>Thank you! A confirmation email is on its way.</strong></p>' : ''}
<div class="card"><p>Status: <span class="badge">${statusLabel[order.status]}</span></p>
<p>${order.quantity} x ${esc(order.product.name)}, total <strong>${euros(order.product.price * order.quantity)}</strong></p>
<p>Delivery to: ${esc(order.address)}</p>${invoice}</div>`,
      ),
    )
    return true
  }
  return false
}

async function backOffice(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (!url.pathname.startsWith('/admin')) return false
  const loggedIn = sessions.has(cookie(req, SESSION) ?? '')

  if (url.pathname === '/admin/login' && req.method === 'POST') {
    const email = String((await form(req)).get('email') ?? '')
      .trim()
      .toLowerCase()
    if (email === MERCHANT_EMAIL) {
      const code = String(randomInt(100000, 1000000))
      loginCodes.set(email, code)
      await sendMail(
        email,
        'Your back-office login code',
        `Your login code is ${code}. It is valid for 10 minutes.`,
      )
    }
    // Same answer either way: do not reveal which addresses are merchants.
    html(
      res,
      page(
        'Enter your code',
        `<div class="card"><p>If ${esc(email)} is a merchant account, a 6-digit code was sent to it.</p>
<form method="post" action="/admin/verify"><input type="hidden" name="email" value="${esc(email)}">
<label for="code">Code</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code">
<button type="submit">Log in</button></form></div>`,
        true,
      ),
    )
    return true
  }
  if (url.pathname === '/admin/verify' && req.method === 'POST') {
    const data = await form(req)
    const email = String(data.get('email') ?? '')
    if (loginCodes.get(email) !== String(data.get('code') ?? '').trim()) {
      html(
        res,
        page(
          'Enter your code',
          '<p class="error">Wrong code.</p><a href="/admin">Start again</a>',
          true,
        ),
        401,
      )
      return true
    }
    loginCodes.delete(email)
    const session = randomBytes(16).toString('hex')
    sessions.add(session)
    redirect(res, '/admin', {
      'set-cookie': `${SESSION}=${session}; HttpOnly; Path=/; SameSite=Lax${SECURE}`,
    })
    return true
  }
  if (url.pathname === '/admin/logout') {
    sessions.delete(cookie(req, SESSION) ?? '')
    redirect(res, '/admin')
    return true
  }
  if (!loggedIn) {
    html(
      res,
      page(
        'Merchant login',
        `<div class="card"><form method="post" action="/admin/login"><label for="email">Merchant email</label>
<input id="email" name="email" type="email" required><button type="submit">Send me a code</button></form></div>`,
        true,
      ),
    )
    return true
  }
  if (url.pathname === '/admin' && req.method === 'GET') {
    const rows = orders
      .map(
        (o) =>
          `<tr><td><a href="/admin/orders/${o.id}">#${o.id}</a></td><td>${esc(o.name)}</td><td>${o.quantity} x ${esc(o.product.name)}</td><td>${euros(o.product.price * o.quantity)}</td><td>${statusLabel[o.status]}</td></tr>`,
      )
      .join('')
    html(
      res,
      page(
        'Orders',
        orders.length
          ? `<table><tr><th>Order</th><th>Customer</th><th>Items</th><th>Total</th><th>Status</th></tr>${rows}</table>`
          : '<p>No orders yet. Refresh this page later.</p>',
        true,
      ),
    )
    return true
  }
  const match = url.pathname.match(/^\/admin\/orders\/(\d+)(\/status|\/invoice)?$/)
  const order = orders.find((o) => o.id === Number(match?.[1]))
  if (!match || !order) return false
  if (match[2] === '/status' && req.method === 'POST') {
    const status = String((await form(req)).get('status')) as Status
    if (!(status in statusLabel)) return false
    order.status = status
    if (status === 'shipped')
      await sendMail(
        order.email,
        `Your order #${order.id} has shipped`,
        // Planted bug: the token is missing from this link.
        `Hello ${order.name},\n\nGood news: your order #${order.id} is on its way.\n\nTrack it: ${BASE_URL}/orders/${order.id}${FIX_TRACKING_LINK ? `?token=${order.token}` : ''}\n\nDemo Shop`,
      )
    redirect(res, `/admin/orders/${order.id}?saved=1`)
    return true
  }
  if (match[2] === '/invoice' && req.method === 'POST') {
    const file = (await form(req)).get('invoice')
    if (!(file instanceof File) || file.size === 0) {
      html(res, page('Invoice', '<p class="error">Choose a file first.</p>', true), 400)
      return true
    }
    order.invoice = {
      name: file.name,
      type: file.type,
      data: Buffer.from(await file.arrayBuffer()),
    }
    redirect(res, `/admin/orders/${order.id}?saved=1`)
    return true
  }
  const options = (Object.keys(statusLabel) as Status[])
    .map(
      (s) =>
        `<option value="${s}"${s === order.status ? ' selected' : ''}>${statusLabel[s]}</option>`,
    )
    .join('')
  html(
    res,
    page(
      `Order #${order.id}`,
      `${url.searchParams.has('saved') ? '<p><strong>Saved.</strong></p>' : ''}
<div class="card"><p>${order.quantity} x ${esc(order.product.name)}, ${euros(order.product.price * order.quantity)}</p>
<p>${esc(order.name)} · ${esc(order.email)}<br>${esc(order.address)}</p>
<p>Placed ${order.createdAt.toISOString().slice(0, 16).replace('T', ' ')} UTC</p></div>
<div class="card"><form method="post" action="/admin/orders/${order.id}/status"><label for="status">Status</label>
<select id="status" name="status">${options}</select><button type="submit">Update status</button></form></div>
<div class="card"><form method="post" action="/admin/orders/${order.id}/invoice" enctype="multipart/form-data">
<label for="invoice">Invoice (PDF)</label><input id="invoice" name="invoice" type="file" accept="application/pdf">
<button type="submit">Upload invoice</button></form>${order.invoice ? `<p>Current invoice: ${esc(order.invoice.name)}</p>` : ''}</div>`,
      true,
    ),
  )
  return true
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', BASE_URL)
    if (url.pathname === '/health') return void res.end('ok')
    // Test-only reset, called by the scenario's run setup: a clean slate without a restart.
    if (url.pathname === '/__test/reset' && req.method === 'POST') {
      orders.length = 0
      loginCodes.clear()
      sessions.clear()
      return void res.end('reset')
    }
    // Checkpoints (target.snapshot / target.restore): the whole state as JSON, and back.
    if (url.pathname === '/__test/snapshot' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return void res.end(
        JSON.stringify({
          orders: orders.map((o) => ({
            ...o,
            product: o.product.id,
            invoice: o.invoice && { ...o.invoice, data: o.invoice.data.toString('base64') },
          })),
          loginCodes: [...loginCodes],
          sessions: [...sessions],
        }),
      )
    }
    if (url.pathname === '/__test/restore' && req.method === 'POST') {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const saved = JSON.parse(raw) as {
        orders: (Omit<Order, 'product' | 'invoice' | 'createdAt'> & {
          product: string
          invoice?: { name: string; type: string; data: string }
          createdAt: string
        })[]
        loginCodes: [string, string][]
        sessions: string[]
      }
      orders.splice(
        0,
        orders.length,
        ...saved.orders.map((o) => ({
          ...o,
          product: products.find((p) => p.id === o.product) as Product,
          invoice: o.invoice && { ...o.invoice, data: Buffer.from(o.invoice.data, 'base64') },
          createdAt: new Date(o.createdAt),
        })),
      )
      loginCodes.clear()
      for (const [k, v] of saved.loginCodes) loginCodes.set(k, v)
      sessions.clear()
      for (const id of saved.sessions) sessions.add(id)
      return void res.end('restored')
    }
    if ((await shop(req, res, url)) || (await backOffice(req, res, url))) return
    html(res, page('Not found', '<p>This page does not exist.</p>'), 404)
  } catch (error) {
    console.error(error)
    if (!res.headersSent)
      html(res, page('Error', '<p class="error">Something went wrong.</p>'), 500)
  }
}).listen(PORT, () => console.log(`demo-shop on ${BASE_URL}`))
