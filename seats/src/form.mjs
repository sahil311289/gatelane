// Stripe's form encoding. Braces stay literal so `{CHECKOUT_SESSION_ID}` is
// not percent-encoded; Stripe refuses the success URL when that token is escaped.

export function encodeForm(value, prefix = '') {
  const parts = [];
  const append = (key, item) => {
    if (item === undefined || item === null) return;
    if (Array.isArray(item)) {
      item.forEach((entry, index) => append(`${key}[${index}]`, entry));
      return;
    }
    if (typeof item === 'object') {
      for (const [child, nested] of Object.entries(item)) append(`${key}[${child}]`, nested);
      return;
    }
    parts.push(`${encodeURIComponent(key)}=${encodeStripe(item)}`);
  };
  if (prefix) append(prefix, value);
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) append(key, item);
  }
  return parts.join('&');
}

function encodeStripe(value) {
  return encodeURIComponent(String(value)).replace(/%7B/gi, '{').replace(/%7D/gi, '}');
}
