const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const sqlPath = path.join(__dirname, '..', 'src', 'db', 'migrations', '001_initial_schema.sql');
const sql = fs.readFileSync(sqlPath, 'utf8');

test('initial migration defines all required tables', () => {
  const tables = [
    'users',
    'restaurants',
    'riders',
    'orders',
    'order_events',
    'offers',
    'idempotency_keys',
    'webhook_events',
  ];

  for (const table of tables) {
    assert.match(sql, new RegExp(`CREATE TABLE ${table}\\s*\\(`), `missing table: ${table}`);
  }
});

test('initial migration enforces required constraints and partial unique index', () => {
  assert.match(sql, /CHECK\s*\(\s*role\s+IN\s*\('customer',\s*'restaurant',\s*'rider',\s*'admin'\)\s*\)/);
  assert.match(sql, /CHECK\s*\(\s*load\s*>=\s*0\s+AND\s+load\s*<=\s*capacity\s*\)/);
  assert.match(sql, /total\s+INTEGER\s+NOT\s+NULL\s+CHECK\s*\(\s*total\s*>=\s*0\s*\)/);
  assert.match(
    sql,
    /CREATE UNIQUE INDEX idx_offers_one_pending_per_order[\s\S]*ON offers \(order_id\)[\s\S]*WHERE status = 'pending'/,
  );
  assert.match(sql, /UNIQUE\s*\(\s*customer_id,\s*key\s*\)/);
  assert.match(sql, /event_id\s+TEXT\s+NOT\s+NULL\s+UNIQUE/);
});
