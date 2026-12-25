// GET /api/artworks
// Reads the artworks straight from Stripe: every Payment Link = one artwork.
//  - Product name / description / photo  -> title / description / image
//  - Product metadata (optional): medium, dimensions, year
//  - Link deactivated, or its one-payment limit reached -> shown as "Sold"
//  - Product archived in Stripe -> hidden from the site
// Needs one secret in Cloudflare: STRIPE_SECRET_KEY (a restricted, read-only key).

const STRIPE = 'https://api.stripe.com/v1';
const CACHE_SECONDS = 60;
const MAX_LOOKUPS = 30;

export async function handleArtworks(request, env, ctx) {
  if (!env.STRIPE_SECRET_KEY) {
    return json({ artworks: [], demo: true }, 0);
  }

  const cache = caches.default;
  const cacheKey = new Request(new URL('/api/artworks', request.url).toString());
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  try {
    const artworks = await loadArtworks(env.STRIPE_SECRET_KEY);
    const res = json({ artworks }, CACHE_SECONDS);
    ctx.waitUntil(cache.put(cacheKey, res.clone()));
    return res;
  } catch (err) {
    console.error(err);
    return json({ error: 'unavailable' }, 0, 502);
  }
}

export async function loadArtworks(key, fetchImpl = fetch) {
  const stripe = async (path) => {
    const r = await fetchImpl(STRIPE + path, {
      headers: { Authorization: `Bearer ${key}` },
    });
    if (!r.ok) throw new Error(`Stripe ${r.status} on ${path}`);
    return r.json();
  };

  // All pages of a list. Keep the number of calls small: Cloudflare's free plan allows
  // 50 outgoing requests per visit, so never make one call per payment link.
  const listAll = async (path) => {
    const all = [];
    let after = '';
    for (let page = 0; page < 10; page++) {
      const res = await stripe(`${path}${after ? `&starting_after=${after}` : ''}`);
      all.push(...res.data);
      if (!res.has_more || res.data.length === 0) break;
      after = res.data[res.data.length - 1].id;
    }
    return all;
  };

  // 1. All payment links (with their price) and all products
  const [links, products] = await Promise.all([
    listAll('/payment_links?limit=100&expand%5B%5D=data.line_items'),
    listAll('/products?limit=100'),
  ]);
  const productById = new Map(products.map((p) => [p.id, p]));

  // Stripe leaves products created together with a payment link out of that list, so look
  // those up one by one (once per product, and capped to stay under the 50-request limit).
  const productId = (link) => link.line_items?.data?.[0]?.price?.product;
  const missing = [...new Set(links.map(productId))].filter((id) => id && !productById.has(id));
  await Promise.all(
    missing.slice(0, MAX_LOOKUPS).map(async (id) => {
      try { productById.set(id, await stripe(`/products/${id}`)); } catch (err) { console.error(err); }
    })
  );

  // 2. Match each link with its product
  const items = links.map((link) => {
    const line = link.line_items && link.line_items.data && link.line_items.data[0];
    const price = line && line.price;
    if (!price) return null;
    // If a product couldn't be looked up, the link alone still says whether the piece is sold.
    const product = productById.get(price.product) || {};
    if (product.deleted || product.active === false) return null; // archived = hidden

    const limit = link.restrictions && link.restrictions.completed_sessions;
    const limitReached = limit ? limit.count >= limit.limit : false;
    const sold = !link.active || limitReached;
    const meta = product.metadata || {};

    return {
      id: link.id,
      slug: meta.slug || (link.metadata && link.metadata.slug) || '',
      title: product.name || '',
      description: product.description || '',
      image: (product.images || [])[0] || null,
      gallery: (product.images || []).map((src) => ({ src, fill: true })),
      price: price.unit_amount,
      currency: price.currency,
      url: sold ? null : link.url,
      sold,
      collection: meta.collection || '',
      medium: meta.medium || meta.technique || '',
      dimensions: meta.dimensions || meta.format || '',
      year: meta.year || meta.annee || '',
      created: product.created || 0,
    };
  });

  // Available first, then newest first
  return items
    .filter(Boolean)
    .sort((a, b) => Number(a.sold) - Number(b.sold) || b.created - a.created);
}

function json(body, maxAge, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': maxAge ? `public, max-age=${maxAge}` : 'no-store',
    },
  });
}
