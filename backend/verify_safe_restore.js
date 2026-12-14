const assert = require('assert');
const AdmZip = require('adm-zip');
const fs = require('fs');
const path = require('path');
const {
  parseAndValidateBackupZip,
  resolveBackupRecords,
  getDependencyOrderedModels,
  dryRunRestore,
  executeSafeRestore,
} = require('./utils/safeRestore');

async function runTests() {
  console.log('=== AO Core Safe Restore Verification ===');

  // 1. Test ZIP integrity validation
  assert.throws(() => parseAndValidateBackupZip(null), /missing/i);
  const badZip = new AdmZip();
  badZip.addFile('wrong.txt', Buffer.from('hello', 'utf8'));
  assert.throws(() => parseAndValidateBackupZip(badZip.toBuffer()), /missing db_backup\.json/i);
  console.log('✓ 1. ZIP integrity validation passed');

  // 2. Test resolveBackupRecords: missing vs empty
  const sampleBackup = {
    Customer: [{ id: 1, name: 'Test Customer' }],
    Product: [], // Empty like AO_Core_Backup_2026-07-26.zip
  };
  const custRes = resolveBackupRecords(sampleBackup, 'Customer');
  assert.strictEqual(custRes.found, true);
  assert.strictEqual(custRes.records.length, 1);

  const prodRes = resolveBackupRecords(sampleBackup, 'Product');
  assert.strictEqual(prodRes.found, true);
  assert.strictEqual(prodRes.records.length, 0);

  const missingRes = resolveBackupRecords(sampleBackup, 'WebsiteOrder');
  assert.strictEqual(missingRes.found, false);
  assert.strictEqual(missingRes.records, null);
  console.log('✓ 2. Missing-model vs empty-table resolution passed');

  // 3. Test dependency ordering (Parent before Child)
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
      InvoiceItem: {
        name: 'InvoiceItem',
        primaryKeyAttribute: 'id',
        rawAttributes: { id: { autoIncrement: true }, invoiceId: { allowNull: false } },
        getTableName: () => 'InvoiceItems',
        associations: {
          invoice: { associationType: 'BelongsTo', target: { name: 'Invoice' }, foreignKey: 'invoiceId' },
        },
        count: async () => 41,
        findAll: async () => [{ id: 1 }],
        destroy: async () => {},
        bulkCreate: async () => {},
      },
      Invoice: {
        name: 'Invoice',
        primaryKeyAttribute: 'id',
        rawAttributes: { id: { autoIncrement: true }, customerId: { allowNull: false } },
        getTableName: () => 'Invoices',
        associations: {
          customer: { associationType: 'BelongsTo', target: { name: 'Customer' }, foreignKey: 'customerId' },
        },
        count: async () => 201,
        findAll: async () => [{ id: 10 }],
        destroy: async () => {},
        bulkCreate: async () => {},
      },
      Customer: {
        name: 'Customer',
        primaryKeyAttribute: 'id',
        rawAttributes: { id: { autoIncrement: true } },
        getTableName: () => 'Customers',
        associations: {},
        count: async () => 67,
        findAll: async () => [{ id: 100 }],
        destroy: async () => {},
        bulkCreate: async () => {},
      },
      Product: {
        name: 'Product',
        primaryKeyAttribute: 'id',
        rawAttributes: { id: { autoIncrement: true } },
        getTableName: () => 'Products',
        associations: {},
        count: async () => 50,
        findAll: async () => [{ id: 500 }],
        destroy: async () => {
          throw new Error('CRITICAL: Product table with 0 backup records was destroyed!');
        },
        bulkCreate: async () => {},
      },
      User: {
        name: 'User',
        primaryKeyAttribute: 'id',
        rawAttributes: { id: { autoIncrement: true } },
        getTableName: () => 'Users',
        associations: {},
        count: async () => 7,
        findAll: async () => [{ id: 1 }],
        destroy: async () => {},
        bulkCreate: async () => {},
      },
    },
  };

  const { insertOrder, deleteOrder } = getDependencyOrderedModels(mockSequelize);
  assert.ok(insertOrder.indexOf('Customer') < insertOrder.indexOf('Invoice'), 'Customer must be inserted before Invoice');
  assert.ok(insertOrder.indexOf('Invoice') < insertOrder.indexOf('InvoiceItem'), 'Invoice must be inserted before InvoiceItem');
  assert.ok(deleteOrder.indexOf('InvoiceItem') < deleteOrder.indexOf('Invoice'), 'InvoiceItem must be deleted before Invoice');
  console.log('✓ 3. Dependency-aware topological sort passed');

  // 4. Test AO_Core_Backup_2026-07-26.zip-like payload (Products: 0)
  const aoBackup = {
    Customer: [{ id: 100, name: 'Cust 1' }],
    Invoice: [{ id: 10, customerId: 100 }],
    InvoiceItem: [{ id: 1, invoiceId: 10 }],
    User: [{ id: 1, email: 'admin@ao.com' }, { id: 2, email: 'staff@ao.com' }],
    Product: [], // Empty!
  };
  const aoZip = new AdmZip();
  aoZip.addFile('db_backup.json', Buffer.from(JSON.stringify(aoBackup), 'utf8'));
  const aoBuf = aoZip.toBuffer();

  const dryRun = await dryRunRestore(mockSequelize, aoBuf);
  assert.strictEqual(dryRun.valid, true);
  assert.strictEqual(dryRun.dialect, 'postgres');
  const prodPlan = dryRun.models.find(m => m.modelName === 'Product');
  assert.strictEqual(prodPlan.action, 'PRESERVE_EMPTY');
  console.log('✓ 4. Dry-run preview & empty-table preservation passed');

  // 5. Test confirmation requirement
  await assert.rejects(
    () => executeSafeRestore(mockSequelize, aoBuf, { id: 1 }, { confirmRestore: false }),
    /confirmation/i
  );
  console.log('✓ 5. Explicit Super Admin confirmation requirement passed');

  // 6. Test PostgreSQL execution (no FOREIGN_KEY_CHECKS, Products preserved, snapshot created)
  const result = await executeSafeRestore(mockSequelize, aoBuf, { id: 1 }, { confirmRestore: true });
  assert.strictEqual(result.success, true);
  assert.strictEqual(result.dialect, 'postgres');
  assert.ok(result.snapshotFileName.startsWith('pre_restore_snapshot_'));
  assert.strictEqual(result.restoredCounts.User, 1); // User 1 (Super Admin) excluded from re-insert
  const snapPath = path.join(__dirname, 'backups', result.snapshotFileName);
  assert.ok(fs.existsSync(snapPath), 'Pre-restore snapshot file must exist');
  fs.unlinkSync(snapPath); // Clean up test snapshot
  console.log('✓ 6. PostgreSQL safe restore, Super Admin preservation & snapshot passed');

  console.log('ALL SAFE RESTORE TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
