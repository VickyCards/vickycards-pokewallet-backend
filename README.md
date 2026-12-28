# Vickycards PokéWallet Backend

A small Node.js proxy that keeps the PokéWallet API key on the server. Shopify theme code must call this backend; never put the PokéWallet key in Liquid, browser JavaScript, or a public repository.

## Endpoints

- `GET /health` — service health check
- `GET /api/search?q=pikachu&limit=20&page=1&lang=de` — search cards
- `GET /api/cards/:id` — card details
- `GET /api/images/:id?size=high&lang=de` — proxy card image bytes

The proxy sends the secret in the `X-API-Key` header to `https://api.pokewallet.io`.

## Local setup

Requires Node.js 20 or newer.

1. Copy `.env.example` to `.env`.
2. Add a newly generated PokéWallet API key to `.env` (never commit it).
3. Set `ALLOWED_ORIGINS` to the exact Shopify storefront origin(s).
4. Run `npm install` and `npm start`.

## Render deployment

Create a Node web service from this repository:

- Region: Frankfurt
- Build command: `npm install`
- Start command: `npm start`
- Health check path: `/health`
- Environment variables:
  - `POKEWALLET_API_KEY`: your newly rotated key
  - `ALLOWED_ORIGINS`: exact Shopify storefront origin(s), comma-separated

Do not add the API key to GitHub. The repository should contain no real credentials.

## Important

API access does not automatically grant commercial redistribution rights for card images or other data. Confirm PokéWallet's applicable license/terms before publishing images or reselling catalog data through the shop.