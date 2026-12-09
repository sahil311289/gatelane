# A second bridge

Gatelane is owned by Zelo LLC. The first bridge is free. It never calls home. Another bridge, with its own bot and its own repo, is **[$50 per month](https://buy.stripe.com/6oU00lbnA0kTaMr7RR6sw04)**. The quantity on that page is how many extra bridges.

Run `make wizard` in a checkout that already has a bridge and choose **Add another bridge**. The wizard opens Stripe. It writes nothing until the payment is confirmed. Each extra bridge is one seat on that subscription. Stopping payment stops new bridges. A bridge that is already running keeps running, and you can still change it.

Two bots cannot share a token. The wizard asks for a new one from BotFather.

This is not the managed seat and not the setup engagement. Those are in `docs/managed.md`. Here you run the bridge yourself. The $50 is only permission to create another one.

## What the service is

The check lives in `seats/` in this repo. It is not a folder named `license`, because that name is the MIT `LICENSE` file. A small process on a VPS answers the wizard. The wizard in `bridge/src/license.mjs` calls `https://gatelane.net`.

The same process serves the public site at `/`. Search engines get HTML, a sitemap, and `robots.txt`. Answer engines also get `/llms.txt` and `/index.md`. `/health` stays JSON.

Stripe secrets stay on the VPS, in `/etc/gatelane/license.env`. They are not in the repo and not in `.env.vps`.

## Run it on the VPS

Ubuntu, a domain pointed at the machine, Node 20 or newer, and Caddy (or nginx) for HTTPS. The process listens on `127.0.0.1:8787` only.

```sh
sudo mkdir -p /opt/gatelane /var/lib/gatelane /etc/gatelane
sudo rsync -a seats /opt/gatelane/
sudo install -m 0600 /dev/null /etc/gatelane/license.env
```

`/etc/gatelane/license.env`:

```sh
LICENSE_PUBLIC_URL=https://gatelane.net
LICENSE_STORE=/var/lib/gatelane/installs.json
LICENSE_HOST=127.0.0.1
PORT=8787
STRIPE_SECRET_KEY=rk_...
STRIPE_WEBHOOK_SECRET=whsec_...
STRIPE_PRICE_EXTRA_BRIDGE=price_...
```

The Stripe key should be a restricted key. It needs Checkout Sessions, Subscriptions, Invoices, Charges, and Customer Portal. The price is the product already on that payment link, **Gatelane- 1 extra bridge**, **$50 USD per month**. Do not put that price on the managed product or the setup product, and do not create a second product for it.

Copy that product's price id into `STRIPE_PRICE_EXTRA_BRIDGE`. The server does not invent a price. `make wizard` charges that price and puts this machine's install id on the Checkout session. The public link alone does not name a machine, so a payment there is not a seat until the wizard has attached one.

```sh
sudo cp seats/ops/gatelane-license.service /etc/systemd/system/gatelane-license.service
sudo systemctl daemon-reload
sudo systemctl enable --now gatelane-license.service
```

Caddy, with the domain that points at this machine:

```
gatelane.net {
	reverse_proxy 127.0.0.1:8787
}
```

The webhook Stripe calls is `https://gatelane.net/webhook`. Subscribe it to:

- `checkout.session.completed`
- `checkout.session.async_payment_succeeded`
- `checkout.session.async_payment_failed`
- `customer.subscription.updated`
- `customer.subscription.deleted`
- `invoice.paid`
- `invoice.payment_failed`
- `charge.dispute.created`
- `charge.dispute.closed`
- `charge.refunded`
- `radar.early_fraud_warning.created`

A seat is counted only when the Checkout session is paid. `active` and `trialing` count. A past-due subscription, a cancellation, a full refund, a dispute, or an early fraud warning stops new bridges. Nothing on this server stops a bridge that is already installed.

In the Dashboard, turn on the Customer Portal so a buyer can cancel or change the card. The wizard prints that link once they have a subscription.

`make license` runs the same process on your laptop, on port 8787, for a test. The VPS runs the systemd unit.

If you charge customers in the US or the EU, turn on Stripe Tax only after you have a registration there, and set a tax code on this Product. The server does not enable automatic tax. Without a registration, Stripe would collect nothing while looking as if tax were on.

Check it:

```sh
curl -s https://gatelane.net/health
```

That returns `{"ok":true}`. Checkout stays unavailable until the three Stripe values are in the env file, and answers 503 until then.
