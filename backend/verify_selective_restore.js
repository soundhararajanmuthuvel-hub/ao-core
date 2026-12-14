const assert = require('assert');
const AdmZip = require('adm-zip');
const fs = require('fs');
const path = require('path');
const {
  dryRunSelectiveRestore,
  executeSelectiveRestore,
} = require('./utils/selectiveRestore');

async function runTests() {
  console.log('=== AO Core Selective Historical Recovery Verification ===');

  const now = new Date('2026-12-14T10:00:00Z');
  const older = new Date('2026-07-26T10:00:00Z');

  const mockSequelize = {
    getDialect: () => 'postgres',
    transaction: async () => ({
      commit: async () => {},
      rollback: async () => {},
    }),
    query: async (sql) => {
      if (sql.includes('FOREIGN_KEY_CHECKS')) {
        throw new Error('CRITICAL: MySQL FOREIGN_KEY_CHECKS executed on postgres!');
      }
      return [];
    },
    models: {
      Customer: {
        name: 'Customer',
        primaryKeyAttribute: 'id',
        rawAttributes: { id: { autoIncrement: true } },
        getTableName: () => 'Customers',
        associations: {},
        findAll: async () => [
          { id: 1, phone: '9999999999', email: 'existing@ao.com', updatedAt: now },
        ],
        count: async () => 2,
        bulkCreate: async () => {},
        destroy: async () => { throw new Error('CRITICAL: destroy() must NEVER be called in selective restore!'); },
      },
      Product: {
        name: 'Product',
        primaryKeyAttribute: 'id',
        rawAttributes: { id: { autoIncrement: true } },
        getTableName: () => 'Products',
        associations: {},
        findAll: async () => [{ id: 1, name: 'Live Product' }], // Product 3 does NOT exist
        count: async () => 1,
        destroy: async () => { throw new Error('CRITICAL: Product must NEVER be destroyed!'); },
      },
      Invoice: {
        name: 'Invoice',
        primaryKeyAttribute: 'id',
        rawAttributes: { id: { autoIncrement: true }, customerId: { allowNull: false } },
        getTableName: () => 'Invoices',
        associations: {
          customer: { associationType: 'BelongsTo', target: { name: 'Customer' }, foreignKey: 'customerId' },
        },
        findAll: async () => [],
        count: async () => 1,
        bulkCreate: async () => {},
        destroy: async () => { throw new Error('CRITICAL: destroy() must NEVER be called!'); },
      },
      InvoiceItem: {
        name: 'InvoiceItem',
        primaryKeyAttribute: 'id',
        rawAttributes: { id: { autoIncrement: true }, invoiceId: { allowNull: false }, productId: { allowNull: true } },
        getTableName: () => 'InvoiceItems',
        associations: {
          invoice: { associationType: 'BelongsTo', target: { name: 'Invoice' }, foreignKey: 'invoiceId' },
          product: { associationType: 'BelongsTo', target: { name: 'Product' }, foreignKey: 'productId' },
        },
        findAll: async () => [],
        count: async () => 1,
        bulkCreate: async () => {},
        destroy: async () => { throw new Error('CRITICAL: destroy() must NEVER be called!'); },
      },
      Payment: {
        name: 'Payment',
        primaryKeyAttribute: 'id',
        rawAttributes: { id: { autoIncrement: true }, customerId: { allowNull: false } },
        getTableName: () => 'Payments',
        associations: {
          customer: { associationType: 'BelongsTo', target: { name: 'Customer' }, foreignKey: 'customerId' },
        },
        findAll: async () => [],
        count: async () => 1,
        bulkCreate: async () => {},
        destroy: async () => { throw new Error('CRITICAL: destroy() must NEVER be called!'); },
      },
      ReturnItem: {
        name: 'ReturnItem',
        primaryKeyAttribute: 'id',
        rawAttributes: { id: { autoIncrement: true }, productId: { allowNull: false } },
        getTableName: () => 'ReturnItems',
        associations: {
          product: { associationType: 'BelongsTo', target: { name: 'Product' }, foreignKey: 'productId' },
        },
        findAll: async () => [],
        count: async () => 0,
      },
    },
  };

  // Backup mimicking AO_Core_Backup_2026-07-26.zip:
  // - Mixed valid & invalid InvoiceItems (missing Product ID 999, missing Invoice ID 888, valid Product ID 1)
  // - ReturnItem referencing missing Product ID 3
  const backup = {
    Customer: [
      { id: 1, phone: '9999999999', updatedAt: older }, // Older than live -> SKIP
      { id: 2, phone: '8888888888', updatedAt: older }, // New -> INSERT
      { id: 99, phone: '9999999999', updatedAt: older }, // Same phone, different ID -> CONFLICT
    ],
    Invoice: [{ id: 10, invoiceNumber: 'INV-001', customerId: 2 }],
    InvoiceItem: [
      { id: 100, invoiceId: 10, productId: 1 },   // Valid -> INSERT
      { id: 101, invoiceId: 10, productId: 999 }, // Missing Product 999 -> SKIP orphan
      { id: 102, invoiceId: 888, productId: 1 },  // Missing Invoice 888 -> SKIP orphan
    ],
    Payment: [{ id: 200, paymentNumber: 'PAY-001', customerId: 2 }],
    Product: [], // Empty
    ReturnItem: [{ id: 50, productId: 3 }], // Missing Product ID 3 (excluded from selective targets)
  };

  const zip = new AdmZip();
  zip.addFile('db_backup.json', Buffer.from(JSON.stringify(backup), 'utf8'));
  const zipBuf = zip.toBuffer();

  // 1. Dry-run preview
  const dryRun = await dryRunSelectiveRestore(mockSequelize, zipBuf);
  assert.strictEqual(dryRun.valid, true, 'Selective dry-run should pass FK validation');
  assert.strictEqual(dryRun.dialect, 'postgres');

  const custSummary = dryRun.models.find(m => m.modelName === 'Customer');
  assert.strictEqual(custSummary.actions.INSERT, 1);
  assert.strictEqual(custSummary.actions.SKIP, 1);
  assert.strictEqual(custSummary.actions.CONFLICT, 1);
  assert.strictEqual(dryRun.conflicts.length, 1);

  const itemStats = dryRun.dependencyStats.InvoiceItem;
  assert.strictEqual(itemStats.totalInBackup, 3);
  assert.strictEqual(itemStats.eligibleForInsert, 1);
  assert.strictEqual(itemStats.missingProductRefs, 1);
  assert.strictEqual(itemStats.missingInvoiceRefs, 1);
  assert.strictEqual(itemStats.skippedOrphans, 2);
  console.log('✓ 1. Dry-run INSERT / SKIP / CONFLICT & orphan InvoiceItem filtering passed');

  // 2. Approval requirement
  await assert.rejects(
    () => executeSelectiveRestore(mockSequelize, zipBuf, { id: 1 }, { confirmSelectiveRestore: false }),
    /approval/i
  );
  console.log('✓ 2. Explicit Super Admin approval requirement passed');

  // 3. Execute selective restore
  const result = await executeSelectiveRestore(mockSequelize, zipBuf, { id: 1 }, { confirmSelectiveRestore: true });
  assert.strictEqual(result.success, true);
  assert.strictEqual(result.insertedCounts.Customer, 1);
  assert.strictEqual(result.insertedCounts.Invoice, 1);
  assert.strictEqual(result.insertedCounts.InvoiceItem, 1);
  assert.strictEqual(result.insertedCounts.Payment, 1);
  assert.ok(result.snapshotFileName.startsWith('pre_restore_snapshot_'));
  const snapPath = path.join(__dirname, 'backups', result.snapshotFileName);
  assert.ok(fs.existsSync(snapPath), 'Pre-import snapshot must exist');
  fs.unlinkSync(snapPath);
  console.log('✓ 3. Selective restore execution, snapshot & verification passed');

  console.log('ALL SELECTIVE RESTORE TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
