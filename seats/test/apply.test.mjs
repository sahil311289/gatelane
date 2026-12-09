import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyEvent } from '../src/apply.mjs';
import { emptyState, seatsOf } from '../src/store.mjs';

const INSTALL = '11111111-1111-4111-8111-111111111111';

function subscription(status = 'active', quantity = 1) {
  return {
    id: 'sub_1',
    customer: 'cus_1',
    status,
    metadata: { install_id: INSTALL },
    items: { data: [{ id: 'si_1', quantity }] },
  };
}

function stripeFor(sub = subscription()) {
  return {
    retrieveSubscription: async () => sub,
    retrieveCharge: async () => ({ id: 'ch_1', invoice: 'in_1' }),
    retrieveInvoice: async () => ({ id: 'in_1', subscription: 'sub_1' }),
  };
}

test('an unpaid session grants nothing', async () => {
  const state = emptyState();
  await applyEvent(state, {
    id: 'evt_unpaid',
    type: 'checkout.session.completed',
    data: { object: { payment_status: 'unpaid', client_reference_id: INSTALL, subscription: 'sub_1' } },
  }, stripeFor());
  assert.equal(seatsOf(state.installs[INSTALL]), 0);
});

test('a paid session grants the subscription quantity', async () => {
  const state = emptyState();
  await applyEvent(state, {
    id: 'evt_paid',
    type: 'checkout.session.completed',
    data: {
      object: {
        payment_status: 'paid',
        client_reference_id: INSTALL,
        customer: 'cus_1',
        subscription: 'sub_1',
      },
    },
  }, stripeFor(subscription('active', 2)));
  assert.equal(seatsOf(state.installs[INSTALL]), 2);
  assert.equal(state.installs[INSTALL].subscriptionId, 'sub_1');
});

test('the same event twice does not change the record again', async () => {
  const state = emptyState();
  const event = {
    id: 'evt_once',
    type: 'checkout.session.completed',
    data: { object: { payment_status: 'paid', client_reference_id: INSTALL, subscription: 'sub_1' } },
  };
  await applyEvent(state, event, stripeFor());
  const again = await applyEvent(state, event, stripeFor(subscription('canceled', 0)));
  assert.equal(again.duplicate, true);
  assert.equal(seatsOf(state.installs[INSTALL]), 1);
});

test('deleting the subscription drops the seat', async () => {
  const state = emptyState();
  state.installs[INSTALL] = { subscriptionId: 'sub_1', quantity: 2, status: 'active', blocked: false, refunded: false, customerId: 'cus_1' };
  await applyEvent(state, {
    id: 'evt_del',
    type: 'customer.subscription.deleted',
    data: { object: { id: 'sub_1', customer: 'cus_1', status: 'canceled', metadata: { install_id: INSTALL } } },
  }, stripeFor());
  assert.equal(seatsOf(state.installs[INSTALL]), 0);
  assert.equal(state.installs[INSTALL].status, 'canceled');
});

test('a dispute blocks new seats and a win lifts the block', async () => {
  const state = emptyState();
  state.installs[INSTALL] = { subscriptionId: 'sub_1', quantity: 1, status: 'active', blocked: false, refunded: false, customerId: 'cus_1' };
  await applyEvent(state, {
    id: 'evt_dispute',
    type: 'charge.dispute.created',
    data: { object: { charge: 'ch_1' } },
  }, stripeFor());
  assert.equal(seatsOf(state.installs[INSTALL]), 0);
  assert.equal(state.installs[INSTALL].blocked, true);
  await applyEvent(state, {
    id: 'evt_won',
    type: 'charge.dispute.closed',
    data: { object: { charge: 'ch_1', status: 'won' } },
  }, stripeFor());
  assert.equal(state.installs[INSTALL].blocked, false);
  assert.equal(seatsOf(state.installs[INSTALL]), 1);
});

test('a full refund removes the seat', async () => {
  const state = emptyState();
  state.installs[INSTALL] = { subscriptionId: 'sub_1', quantity: 1, status: 'active', blocked: false, refunded: false, customerId: 'cus_1' };
  await applyEvent(state, {
    id: 'evt_refund',
    type: 'charge.refunded',
    data: { object: { id: 'ch_1', amount: 5000, amount_refunded: 5000 } },
  }, stripeFor());
  assert.equal(state.installs[INSTALL].refunded, true);
  assert.equal(seatsOf(state.installs[INSTALL]), 0);
});
