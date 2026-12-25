const state = {
  token: localStorage.getItem('twiggy_token') || '',
  user: null,
  sessionId: 'web_' + Math.random().toString(36).slice(2, 8),
  pendingConfirmationId: null,
  requiresHighValue: false,
  activeOrderId: null,
  sseController: null,
};

const $ = (id) => document.getElementById(id);

function authHeaders() {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${state.token}`,
  };
}

function appendMessage(role, text, toolTrace = []) {
  const wrap = document.createElement('div');
  wrap.className = `msg ${role}`;
  const body = document.createElement('div');
  body.className = 'msg-body';
  body.textContent = text;
  wrap.appendChild(body);

  if (toolTrace.length) {
    const traceDiv = document.createElement('div');
    traceDiv.className = 'tool-trace';
    for (const t of toolTrace) {
      const pill = document.createElement('span');
      pill.className = `tool-pill ${t.ok ? '' : 'err'}`;
      pill.textContent = `🔧 ${t.tool}: ${t.ok ? t.summary : t.error?.code || 'ERR'}`;
      traceDiv.appendChild(pill);
    }
    wrap.appendChild(traceDiv);
  }

  $('chatMessages').appendChild(wrap);
  $('chatMessages').scrollTop = $('chatMessages').scrollHeight;
  return { wrap, body };
}

function speakText(text) {
  if (!$('voiceOutToggle').checked || !('speechSynthesis' in window)) return;
  window.speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(text.replace(/[*`#]/g, ''));
  window.speechSynthesis.speak(utter);
}

async function refreshProfile() {
  if (!state.token) return;
  const res = await fetch('/api/profile', { headers: authHeaders() });
  if (!res.ok) {
    state.token = '';
    localStorage.removeItem('twiggy_token');
    $('userBadge').textContent = 'Not signed in';
    return;
  }
  const { user } = await res.json();
  state.user = user;
  $('userBadge').textContent = `${user.city} · ${user.diet} · ₹${user.default_budget}`;
  $('profCity').value = user.city;
  $('profDiet').value = user.diet;
  $('profAllergens').value = (user.allergens || []).join(', ');
  $('profBudget').value = user.default_budget;
  $('saveProfileBtn').hidden = false;
  await refreshCart();
  connectOrderStream();
}

async function refreshCart() {
  if (!state.token) return;
  const res = await fetch('/api/cart', { headers: authHeaders() });
  if (!res.ok) return;
  const cart = await res.json();
  renderCart(cart);
}

function renderCart(cart) {
  const container = $('cartContent');
  if (!cart || !cart.items || cart.items.length === 0) {
    container.innerHTML = '<p class="muted">Your cart is empty.</p>';
    $('cartActions').hidden = true;
    state.pendingConfirmationId = null;
    $('placeOrderBtn').disabled = true;
    return;
  }

  $('cartActions').hidden = false;
  const itemsHtml = cart.items
    .map(
      (i) => `
      <div class="cart-item">
        <div>
          <strong>${i.name}</strong><br/>
          <span class="muted">₹${i.unit_price} × ${i.quantity}</span>
        </div>
        <div class="qty-controls">
          <button class="btn btn-small btn-secondary" data-qty="${i.dish_id}:${i.quantity - 1}">-</button>
          <span>${i.quantity}</span>
          <button class="btn btn-small btn-secondary" data-qty="${i.dish_id}:${i.quantity + 1}">+</button>
        </div>
      </div>`
    )
    .join('');

  container.innerHTML = `
    <div style="margin-bottom:8px;font-size:13px;"><strong>${cart.restaurant?.name || ''}</strong> · ETA ~${cart.eta_minutes}m</div>
    ${itemsHtml}
    <div class="totals">
      <div class="total-row"><span>Subtotal</span><span>₹${cart.subtotal}</span></div>
      <div class="total-row"><span>Delivery</span><span>₹${cart.delivery_fee}</span></div>
      <div class="total-row"><span>Taxes (5%)</span><span>₹${cart.taxes}</span></div>
      <div class="total-row grand"><span>Total</span><span>₹${cart.total_amount}</span></div>
      ${cart.exceeds_budget ? `<div class="error-text">⚠️ Exceeds budget (₹${state.user?.default_budget})</div>` : ''}
      ${cart.requires_high_value_confirm ? `<div class="error-text">⚠️ Over ₹2,000: requires second confirmation</div>` : ''}
    </div>
  `;

  container.querySelectorAll('[data-qty]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const [dishId, q] = btn.dataset.qty.split(':');
      await fetch(`/api/cart/items/${dishId}`, {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify({ quantity: Number(q) }),
      });
      state.pendingConfirmationId = null;
      $('placeOrderBtn').disabled = true;
      await refreshCart();
    });
  });
}

function renderOrderTracker(order) {
  if (!order) return;
  state.activeOrderId = order.id;
  $('trackerStatusBadge').textContent = order.status;
  const steps = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
  const idx = steps.indexOf(order.status);
  const canCancel = order.status === 'PLACED' || order.status === 'ACCEPTED';

  $('trackerContent').innerHTML = `
    <div style="font-size:13px;margin-bottom:8px;">
      <strong>${order.id}</strong> · ${order.restaurant_name || ''}<br/>
      <span class="muted">Total: ₹${order.total_amount || ''} · ETA ~${order.eta_minutes || ''}m</span>
    </div>
    <div class="steps-bar">
      ${steps
        .map(
          (s, i) =>
            `<div class="step-item ${i <= idx && order.status !== 'CANCELLED' ? 'active' : ''}">${s}</div>`
        )
        .join('')}
      ${order.status === 'CANCELLED' ? '<div class="step-item" style="color:#fca5a5;">CANCELLED</div>' : ''}
    </div>
    ${canCancel ? `<button id="cancelOrderBtn" class="btn btn-danger btn-small" style="margin-top:10px;width:100%">Cancel Order</button>` : ''}
  `;

  const cancelBtn = $('cancelOrderBtn');
  if (cancelBtn) {
    cancelBtn.addEventListener('click', async () => {
      const res = await fetch(`/api/orders/${order.id}/cancel`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ reason: 'Cancelled from web UI' }),
      });
      if (res.ok) renderOrderTracker(await res.json());
    });
  }
}

// G3: Live order status pushed into chat & tracker over SSE
async function connectOrderStream() {
  if (state.sseController) state.sseController.abort();
  if (!state.token) return;
  state.sseController = new AbortController();

  try {
    const res = await fetch('/api/orders/events/stream', {
      headers: { Authorization: `Bearer ${state.token}` },
      signal: state.sseController.signal,
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const parts = buf.split('\n\n');
      buf = parts.pop();
      for (const part of parts) {
        const line = part.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        const ev = JSON.parse(line.slice(6));
        if (ev.type === 'order_status') {
          const orderRes = await fetch(`/api/orders/${ev.order_id}`, { headers: authHeaders() });
          if (orderRes.ok) renderOrderTracker(await orderRes.json());
          appendMessage('assistant', `📦 Order ${ev.order_id} status update: ${ev.status}`);
        }
      }
    }
  } catch {
    // Ignore abort errors
  }
}

// G1: Streaming chat with tool-call trace
async function sendChat(message) {
  if (!state.token) {
    $('authModal').hidden = false;
    return;
  }
  appendMessage('user', message);
  const { wrap, body } = appendMessage('assistant', 'Thinking...');
  const traceDiv = document.createElement('div');
  traceDiv.className = 'tool-trace';
  wrap.appendChild(traceDiv);

  let streamedText = '';
  const res = await fetch('/api/chat/stream', {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ message, session_id: state.sessionId }),
  });

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const events = buf.split('\n\n');
    buf = events.pop();
    for (const block of events) {
      const lines = block.split('\n');
      const evType = lines.find((l) => l.startsWith('event: '))?.slice(7);
      const dataLine = lines.find((l) => l.startsWith('data: '))?.slice(6);
      if (!evType || !dataLine) continue;
      const data = JSON.parse(dataLine);

      if (evType === 'tool') {
        const pill = document.createElement('span');
        pill.className = `tool-pill ${data.ok ? '' : 'err'}`;
        pill.textContent = `🔧 ${data.tool}: ${data.ok ? data.summary : data.error?.code || 'ERR'}`;
        traceDiv.appendChild(pill);
      } else if (evType === 'token') {
        streamedText += data.chunk;
        body.textContent = streamedText;
      } else if (evType === 'done') {
        body.textContent = data.reply;
        speakText(data.reply);
        if (data.cart) renderCart(data.cart);
        if (data.preview?.confirmation_id) {
          state.pendingConfirmationId = data.preview.confirmation_id;
          state.requiresHighValue = Boolean(data.preview.requires_high_value_confirm);
          $('placeOrderBtn').disabled = false;
        }
        if (data.order) {
          renderOrderTracker(data.order);
          state.pendingConfirmationId = null;
          $('placeOrderBtn').disabled = true;
        }
      }
    }
  }
}

// Event Listeners
$('chatForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const msg = $('chatInput').value.trim();
  if (!msg) return;
  $('chatInput').value = '';
  sendChat(msg);
});

document.querySelectorAll('.chip').forEach((c) => {
  c.addEventListener('click', () => sendChat(c.dataset.msg));
});

$('clearCartBtn').addEventListener('click', async () => {
  if (!state.token) return;
  await fetch('/api/cart', { method: 'DELETE', headers: authHeaders() });
  await refreshCart();
});

$('previewBtn').addEventListener('click', async () => {
  const res = await fetch('/api/orders/preview', { method: 'POST', headers: authHeaders() });
  const data = await res.json();
  if (res.ok) {
    state.pendingConfirmationId = data.confirmation_id;
    state.requiresHighValue = data.requires_high_value_confirm;
    $('placeOrderBtn').disabled = false;
    appendMessage('assistant', `Preview ready (ID: ${data.confirmation_id}). Total: ₹${data.cart.total_amount}. Click "Place Order" or reply "yes" to confirm.`);
  }
});

$('placeOrderBtn').addEventListener('click', async () => {
  if (!state.pendingConfirmationId) return;
  let highValueConfirmed = false;
  if (state.requiresHighValue) {
    highValueConfirmed = window.confirm('This order exceeds ₹2,000. Confirm again to place this high-value order?');
    if (!highValueConfirmed) return;
  }
  const res = await fetch('/api/orders', {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      confirmation_id: state.pendingConfirmationId,
      high_value_confirmed: highValueConfirmed,
    }),
  });
  const data = await res.json();
  if (res.ok) {
    renderOrderTracker(data);
    await refreshCart();
  } else {
    appendMessage('assistant', `Order failed: ${data.error}`);
  }
});

// Bonus: Voice Input (Web Speech API)
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
if (SpeechRec) {
  const rec = new SpeechRec();
  rec.lang = 'en-IN';
  rec.onresult = (ev) => {
    const transcript = ev.results[0][0].transcript;
    $('chatInput').value = transcript;
    $('micBtn').classList.remove('listening');
    sendChat(transcript);
  };
  rec.onerror = () => $('micBtn').classList.remove('listening');
  $('micBtn').addEventListener('click', () => {
    $('micBtn').classList.add('listening');
    rec.start();
  });
} else {
  $('micBtn').title = 'Voice input not supported in this browser';
}

// Bonus: Group Order Share Link
$('groupShareBtn').addEventListener('click', async () => {
  if (!state.token) return ($('authModal').hidden = false);
  const res = await fetch('/api/group-cart', { method: 'POST', headers: authHeaders() });
  if (res.ok) {
    const { share_code } = await res.json();
    const url = `${window.location.origin}/?group=${share_code}`;
    appendMessage('assistant', `👥 Group Order link created: ${url} (Code: ${share_code}). Friends can view/add items using this code!`);
  }
});

// Auth Modal handlers
$('authModalBtn').addEventListener('click', () => ($('authModal').hidden = false));
$('closeModalBtn').addEventListener('click', () => ($('authModal').hidden = true));

$('quickDemoBtn').addEventListener('click', async () => {
  const res = await fetch('/api/eval/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ diet: 'veg', allergens: ['peanuts'], city: 'Bengaluru', budget: 500 }),
  });
  const { token } = await res.json();
  state.token = token;
  localStorage.setItem('twiggy_token', token);
  $('authModal').hidden = true;
  await refreshProfile();
});

$('authForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const mode = e.submitter?.dataset?.mode || 'login';
  const endpoint = mode === 'signup' ? '/api/auth/signup' : '/api/auth/login';
  const payload = {
    email: $('authEmail').value,
    password: $('authPassword').value,
    city: $('profCity').value,
    diet: $('profDiet').value,
    allergens: $('profAllergens').value.split(',').map((s) => s.trim()).filter(Boolean),
    default_budget: Number($('profBudget').value || 500),
  };
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) {
    $('authError').textContent = data.error || 'Authentication failed';
    return;
  }
  $('authError').textContent = '';
  state.token = data.token;
  localStorage.setItem('twiggy_token', data.token);
  $('authModal').hidden = true;
  await refreshProfile();
});

$('saveProfileBtn').addEventListener('click', async () => {
  const res = await fetch('/api/profile', {
    method: 'PUT',
    headers: authHeaders(),
    body: JSON.stringify({
      city: $('profCity').value,
      diet: $('profDiet').value,
      allergens: $('profAllergens').value.split(',').map((s) => s.trim()).filter(Boolean),
      default_budget: Number($('profBudget').value || 500),
    }),
  });
  if (res.ok) {
    $('authModal').hidden = true;
    await refreshProfile();
  }
});

if (state.token) {
  refreshProfile();
}
