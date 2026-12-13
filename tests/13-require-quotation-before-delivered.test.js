/**
 * TC-13 — Require quotation before DA_GIAO (feat/require-quotation-before-delivered)
 *
 * PUT /orders/:id/status with status DA_GIAO is rejected (400) when the
 * order's quotation is <= 0, unless the order is a warranty order
 * (product_type BAO_HANH). Other statuses are unaffected. Price is set via
 * PATCH /orders/:id { quotation }.
 *
 * Covers:
 *   - quotation 0 + DA_GIAO -> 400 with the Vietnamese message, status unchanged
 *   - PATCH quotation > 0, then DA_GIAO -> 200, status DA_GIAO, warranty_end_date set
 *   - warranty order (quotation 0) -> DA_GIAO allowed
 *   - quotation 0 + other status (DANG_SUA_CHUA) still allowed
 */

const { api, login, transitionStatus } = require('../helpers/api');
const {
  ADMIN_CREDS,
  TECH_CREDS,
  makeCustomer,
  makeBranch,
  makeOrder,
} = require('../fixtures/test-data');

const QUOTATION_REQUIRED_MSG = 'Vui lòng nhập báo giá trước khi chuyển sang trạng thái Đã giao';

let adminToken;
let techToken;
let customerId;
let branchId;

async function createOrder(overrides = {}) {
  const { status, body } = await api.post('/orders', {
    token: techToken,
    body: makeOrder(customerId, branchId, { quotation: 0, ...overrides }),
  });
  expect(status).toBe(201);
  return body.data;
}

beforeAll(async () => {
  adminToken = await login(ADMIN_CREDS.username, ADMIN_CREDS.password);
  techToken = await login(TECH_CREDS.username, TECH_CREDS.password);

  const { body: cBody } = await api.post('/customers', { token: adminToken, body: makeCustomer() });
  customerId = cBody.data.id;

  const { body: bBody } = await api.post('/branches', { token: adminToken, body: makeBranch() });
  branchId = bBody.data.id;
});

afterAll(async () => {
  if (customerId) await api.delete(`/customers/${customerId}`, { token: adminToken });
  if (branchId) await api.delete(`/branches/${branchId}`, { token: adminToken });
});

describe('TC-13 Quotation required before DA_GIAO', () => {
  test('Non-warranty order with quotation 0 cannot move to DA_GIAO (400, status unchanged)', async () => {
    const order = await createOrder();
    expect(Number(order.quotation)).toBe(0);

    const { status, body } = await api.put(`/orders/${order.id}/status`, {
      token: techToken,
      body: { status: 'DA_GIAO' },
    });

    expect(status).toBe(400);
    expect(body.success).toBe(false);
    expect(body.error).toBe(QUOTATION_REQUIRED_MSG);

    const { body: after } = await api.get(`/orders/${order.id}`, { token: techToken });
    expect(after.data.status).toBe('TIEP_NHAN');
    expect(after.data.warranty_end_date).toBeNull();
  });

  test('After PATCH quotation > 0, DA_GIAO succeeds and warranty_end_date is set', async () => {
    const order = await createOrder();

    const first = await api.put(`/orders/${order.id}/status`, {
      token: techToken,
      body: { status: 'DA_GIAO' },
    });
    expect(first.status).toBe(400);

    const patch = await api.patch(`/orders/${order.id}`, {
      token: techToken,
      body: { quotation: 450000 },
    });
    expect(patch.status).toBe(200);
    expect(Number(patch.body.data.quotation)).toBe(450000);

    const { status, body } = await api.put(`/orders/${order.id}/status`, {
      token: techToken,
      body: { status: 'DA_GIAO' },
    });
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.status).toBe('DA_GIAO');
    expect(body.data.warranty_end_date).toBeTruthy();
  });

  test('Warranty (BAO_HANH) order with quotation 0 can move to DA_GIAO', async () => {
    // Source order must be delivered first (it needs a quotation to do so).
    const source = await createOrder({ quotation: 300000 });
    for (const step of ['DANG_KIEM_TRA', 'BAO_GIA', 'DANG_SUA_CHUA', 'SUA_XONG', 'DA_GIAO']) {
      const res = await transitionStatus(techToken, source.id, step);
      expect(res.status).toBe(200);
    }

    const claim = await api.post('/orders/warranty-claim', {
      token: techToken,
      body: {
        source_order_id: source.id,
        branch_id: branchId,
        fault_description: 'E2E bảo hành quotation exempt',
      },
    });
    expect(claim.status).toBe(201);
    const warranty = claim.body.data;
    expect(warranty.product_type).toBe('BAO_HANH');
    expect(Number(warranty.quotation)).toBe(0);

    const { status, body } = await api.put(`/orders/${warranty.id}/status`, {
      token: techToken,
      body: { status: 'DA_GIAO' },
    });
    expect(status).toBe(200);
    expect(body.data.status).toBe('DA_GIAO');
  });

  test('Quotation 0 does not block other statuses (DANG_SUA_CHUA)', async () => {
    const order = await createOrder();

    const { status, body } = await api.put(`/orders/${order.id}/status`, {
      token: techToken,
      body: { status: 'DANG_SUA_CHUA' },
    });
    expect(status).toBe(200);
    expect(body.data.status).toBe('DANG_SUA_CHUA');
  });
});
