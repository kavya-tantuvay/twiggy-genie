const $ = (id) => document.getElementById(id);

/** Builds an element. Text always goes in as text, never as HTML, so nothing from a menu or a model can run here. */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

async function api(path, method = 'GET', body) {
  const response = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message ?? 'Something went wrong. Please try again.');
  return data;
}

/** Reads a stream of server-sent events and hands each one over. */
async function readEvents(response, onEvent) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;
    const events = buffer.split('\n\n');
    buffer = events.pop();
    for (const event of events) if (event.startsWith('data: ')) onEvent(JSON.parse(event.slice(6)));
  }
}

let user = null;
let busy = false;
let spoke = false; // answer aloud only when the user spoke

// ---- Welcome screen ----
let signingUp = false;
function setMode(signup) {
  signingUp = signup;
  $('tab-signup').setAttribute('aria-pressed', signup);
  $('tab-login').setAttribute('aria-pressed', !signup);
  document.querySelector('.signup-only').hidden = !signup;
  $('auth').elements.name.required = signup;
  $('auth').elements.password.autocomplete = signup ? 'new-password' : 'current-password';
  $('auth-submit').textContent = signup ? 'Create account' : 'Log in';
  $('auth-error').textContent = '';
}
$('tab-login').onclick = () => setMode(false);
$('tab-signup').onclick = () => setMode(true);

$('auth').onsubmit = async (event) => {
  event.preventDefault();
  const { name, email, password } = Object.fromEntries(new FormData(event.target));
  await enter(signingUp ? '/api/auth/signup' : '/api/auth/login', signingUp ? { name, email, password } : { email, password }, signingUp);
};
$('guest').onclick = () => enter('/api/auth/guest', {}, true);

async function enter(path, body, isNew) {
  $('auth-error').textContent = '';
  try {
    ({ user } = await api(path, 'POST', body));
    await openShop();
    if (isNew) openProfile();
  } catch (error) {
    $('auth-error').textContent = error.message;
  }
}
$('logout').onclick = async () => { await api('/api/auth/logout', 'POST', {}); location.reload(); };

// ---- Shop ----
async function openShop() {
  $('welcome').hidden = true;
  $('shop').hidden = false;
  showProfileChip();
  const [{ messages, waiting_for_yes }, cart, { orders }, { favourites }] = await Promise.all([
    api('/api/chat'), api('/api/cart'), api('/api/orders'), api('/api/me')]);
  $('messages').replaceChildren();
  if (!messages.length) genieBubble().text.textContent = `Hi${user.name === 'Guest' ? '' : ' ' + user.name}! What would you like to eat?`;
  for (const m of messages) m.role === 'user' ? myBubble(m.text) : (genieBubble().text.textContent = m.text.trim());
  if (waiting_for_yes) $('messages').lastChild.append(confirmButtons());
  showIdeas(favourites);
  showCart(cart);
  if (orders[0]) followOrder(orders[0]);
  scrollDown();
  $('message').focus();
}

function showProfileChip() {
  const allergies = user.allergens.length ? `no ${user.allergens.join(', ').replaceAll('_', ' ')}` : 'no allergies';
  $('open-profile').textContent = `${DIET_NAMES[user.diet]}, ${allergies}, ${user.city}${user.budget ? `, ₹${user.budget}` : ''}`;
}

/** Suggestions change with the time of day. The user's usual comes first. */
function showIdeas(favourites) {
  const hour = new Date().getHours();
  const byTime = hour < 11 ? ['A light South Indian breakfast', 'Idli sambar under ₹300']
    : hour < 16 ? ['A filling lunch under ₹350', 'Something healthy within 30 minutes']
    : hour < 19 ? ['Evening snacks under ₹200', 'Street food, not too spicy']
    : ['Something spicy for dinner', 'A dessert under ₹200'];
  const ideas = [...(favourites[0] ? [`My usual ${favourites[0].name}`] : []), ...byTime, 'Kuch teekha, 300 ke andar'];
  $('ideas').replaceChildren(...ideas.map((text) => el('button', { type: 'button', textContent: text, onclick: () => send(text) })));
}

// ---- Chat ----
const scrollDown = () => { $('messages').scrollTop = $('messages').scrollHeight; };
function myBubble(text) { $('messages').append(el('div', { className: 'me' }, el('p', { textContent: text }))); }
function genieBubble() {
  const trace = el('div', { className: 'trace', hidden: true });
  const text = el('p', { className: 'text' });
  const box = el('div', { className: 'genie' }, trace, text);
  $('messages').append(box);
  return { box, trace, text };
}
const TOOL_NAMES = {
  search_restaurants: 'Searched menus', get_menu: 'Read a menu', add_to_cart: 'Updated the cart', view_cart: 'Checked the cart',
  preview_order: 'Prepared the preview', place_order: 'Placed the order', track_order: 'Checked the order', cancel_order: 'Cancelled the order',
};
function traceLine({ name, args, ok, summary }) {
  return el('div', { className: ok ? '' : 'bad' }, el('b', { textContent: ok ? TOOL_NAMES[name] : `${name} was refused` }), `: ${summary} `,
    el('code', { textContent: Object.keys(args).length ? JSON.stringify(args) : '' }));
}
function confirmButtons() {
  return el('div', { className: 'confirm' },
    el('button', { className: 'primary', textContent: 'Yes, place the order', onclick: () => send('yes') }),
    el('button', { textContent: 'Not yet', onclick: () => send('no') }));
}

async function send(text) {
  text = text.trim();
  if (!text || busy) return;
  busy = true;
  $('send').disabled = true;
  document.querySelectorAll('.confirm').forEach((x) => x.remove());
  myBubble(text);
  const { box, trace, text: reply } = genieBubble();
  reply.textContent = '…';
  scrollDown();
  let answer = '';
  let ask = false;
  try {
    const response = await fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: text }) });
    if (!response.ok) throw new Error((await response.json()).error.message);
    await readEvents(response, (event) => {
      if (event.type === 'text') { answer += event.delta; reply.textContent = answer.trim(); }
      if (event.type === 'tool') { trace.hidden = false; trace.append(traceLine(event)); }
      if (event.type === 'preview') ask = true;
      if (event.type === 'cart') showCart(event.cart);
      if (event.type === 'order') api(`/api/orders/${event.order_id}`).then(followOrder);
      if (event.type === 'error') reply.textContent = event.message;
      scrollDown();
    });
    if (ask || /reply yes once more/i.test(answer)) box.append(confirmButtons());
    if (spoke && 'speechSynthesis' in window) speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance(answer), { lang: 'en-IN' }));
  } catch (error) {
    reply.textContent = error.message;
  }
  spoke = false;
  busy = false;
  $('send').disabled = false;
  scrollDown();
}
$('composer').onsubmit = (event) => { event.preventDefault(); const text = $('message').value; $('message').value = ''; send(text); };
$('new-chat').onclick = async () => { await api('/api/chat', 'DELETE'); await openShop(); };

// ---- Voice (only in browsers that support it) ----
const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
if (Recognition) {
  const ear = Object.assign(new Recognition(), { lang: 'en-IN' });
  $('mic').hidden = false;
  $('mic').onclick = () => ($('mic').classList.contains('on') ? ear.stop() : ear.start());
  ear.onstart = () => $('mic').classList.add('on');
  ear.onend = () => $('mic').classList.remove('on');
  ear.onresult = (event) => { spoke = true; send(event.results[0][0].transcript); };
  ear.onerror = (event) => { if (event.error === 'not-allowed') $('message').placeholder = 'Allow the microphone to speak, or type here'; };
}

// ---- Cart ----
function showCart(cart) {
  const change = async (item, quantity) => {
    document.querySelectorAll('.confirm').forEach((x) => x.remove()); // the old preview no longer matches
    try { showCart(await api('/api/cart/items', 'POST', { dish_id: item.dish_id, quantity, mode: 'set' })); } catch (error) { genieBubble().text.textContent = error.message; }
  };
  $('cart').replaceChildren(
    el('h2', { textContent: cart.items.length ? `Cart from ${cart.restaurant_name}` : 'Your cart' }),
    ...(cart.items.length ? cart.items.map((item) => el('div', { className: 'line' },
      el('span', { textContent: item.name }),
      el('span', { className: 'price', textContent: `₹${item.line_total}` }),
      el('span', { className: 'qty' },
        el('button', { textContent: '−', ariaLabel: `One less ${item.name}`, onclick: () => change(item, item.quantity - 1) }),
        el('span', { textContent: item.quantity }),
        el('button', { textContent: '+', ariaLabel: `One more ${item.name}`, onclick: () => change(item, item.quantity + 1) })),
      el('span', { className: 'spice', title: `Spice ${item.spice_level} of 5`, role: 'img', ariaLabel: `Spice ${item.spice_level} of 5` },
        ...[1, 2, 3, 4, 5].map((n) => el('i', { className: n <= item.spice_level ? 'hot' : '' }))),
    )) : [el('p', { className: 'empty', textContent: 'Nothing here yet. Ask Genie for a dish and it will appear here.' })]),
    ...(cart.items.length ? [
      el('div', { className: 'total' }, el('span', { textContent: 'Total' }), el('span', { textContent: `₹${cart.total}` })),
      el('p', { className: 'small', textContent: `About ${cart.eta_minutes} minutes to ${user.address}` }),
      ...cart.warnings.map((text) => el('p', { className: 'warning', textContent: text })),
      el('p', {}, el('button', { style: 'margin-top:14px', textContent: 'Review and order', onclick: () => send('show my cart') })),
    ] : []),
  );
}

// ---- Live order status ----
const STEPS = [['PLACED', 'Order placed'], ['ACCEPTED', 'Accepted by the restaurant'], ['PREPARING', 'Being cooked'], ['OUT_FOR_DELIVERY', 'On the way'], ['DELIVERED', 'Delivered']];
let following = null;
async function followOrder(order) {
  following = order.order_id;
  showOrder(order);
  while (following === order.order_id && !['DELIVERED', 'CANCELLED'].includes(order.status)) {
    try {
      await readEvents(await fetch(`/api/orders/${order.order_id}/stream`), (event) => {
        if (following !== event.order_id || event.status === order.status) return;
        order = { ...order, status: event.status };
        showOrder(order);
        const news = { PREPARING: 'Your food is being cooked now.', OUT_FOR_DELIVERY: 'Your food is on the way.', DELIVERED: 'Your order is delivered. Enjoy!' }[event.status];
        if (news) { genieBubble().text.textContent = news; scrollDown(); }
      });
    } catch { await new Promise((r) => setTimeout(r, 4000)); }
  }
}
function showOrder(order) {
  const current = STEPS.findIndex(([status]) => status === order.status);
  $('order').hidden = false;
  $('order').replaceChildren(
    el('h2', { textContent: `Order ${order.order_id}` }),
    el('p', { className: 'small', textContent: `${order.items.map((i) => `${i.quantity} × ${i.name}`).join(', ')}, ₹${order.total}` }),
    order.status === 'CANCELLED' ? el('p', { textContent: 'This order was cancelled.' })
      : el('ol', { className: 'steps' }, ...STEPS.map(([, label], i) => el('li', { className: `${i <= current ? 'done' : ''} ${i === current ? 'now' : ''}`, textContent: label }))),
    current >= 0 && current < 2 ? el('button', { textContent: 'Cancel order', onclick: async (event) => {
      event.target.disabled = true;
      try { following = null; showOrder(await api(`/api/orders/${order.order_id}/cancel`, 'POST', {})); } catch (error) { followOrder(await api(`/api/orders/${order.order_id}`)); genieBubble().text.textContent = error.message; }
    } }) : null,
  );
}

// ---- Profile ----
const DIET_NAMES = { veg: 'Vegetarian', jain: 'Jain', eggetarian: 'Eggetarian', nonveg: 'Non-vegetarian' };
async function openProfile() {
  const { cities, allergens } = await api('/api/options');
  const form = $('profile-form').elements;
  form.diet.replaceChildren(...Object.entries(DIET_NAMES).map(([value, textContent]) => el('option', { value, textContent })));
  form.city.replaceChildren(...cities.map((city) => el('option', { textContent: city })));
  $('allergens').replaceChildren(...allergens.map((a) => el('label', {}, el('input', { type: 'checkbox', value: a, checked: user.allergens.includes(a) }), a.replace('_', ' '))));
  form.diet.value = user.diet;
  form.city.value = user.city;
  form.address.value = user.address;
  form.budget.value = user.budget ?? '';
  $('profile-error').textContent = '';
  $('profile').showModal();
}
$('open-profile').onclick = openProfile;
$('save-profile').onclick = async () => {
  const form = $('profile-form').elements;
  const cityChanged = form.city.value !== user.city;
  try {
    ({ user } = await api('/api/me', 'PUT', {
      diet: form.diet.value,
      city: form.city.value,
      address: cityChanged && form.address.value === user.address ? '' : form.address.value,
      allergens: [...$('allergens').querySelectorAll('input:checked')].map((box) => box.value),
      budget: form.budget.value ? Number(form.budget.value) : null,
    }));
    $('profile').close();
    showProfileChip();
    showCart(await api('/api/cart'));
  } catch (error) {
    $('profile-error').textContent = error.message;
  }
};

// ---- Connect another AI app ----
$('open-connect').onclick = () => { $('token-box').hidden = true; $('connect').showModal(); };
$('make-token').onclick = async () => {
  const { token } = await api('/api/me/mcp-token', 'POST', {});
  $('mcp-config').textContent = JSON.stringify({ mcpServers: { twiggy: { command: 'npx', args: ['-y', 'mcp-remote', `${location.origin}/mcp`, '--header', `Authorization: Bearer ${token}`] } } }, null, 2);
  $('token-box').hidden = false;
};
$('copy-config').onclick = async () => { await navigator.clipboard.writeText($('mcp-config').textContent); $('copy-config').textContent = 'Copied'; };
document.querySelectorAll('dialog .close').forEach((button) => { button.onclick = () => button.closest('dialog').close(); });

// ---- Start ----
try {
  ({ user } = await api('/api/me'));
  await openShop();
} catch {
  $('welcome').hidden = false;
}
