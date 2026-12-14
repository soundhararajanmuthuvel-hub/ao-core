const AdmZip = require('adm-zip');
const fs = require('fs');
const path = require('path');
const { Op } = require('sequelize');

const SUPPORTED_DIALECTS = ['postgres', 'sqlite', 'mysql', 'mariadb'];

const LEGACY_ALIASES = {
  InvoiceItem: ['invoiceItems', 'invoice_items'],
  StockMovement: ['stockMovements', 'stock_movements'],
  RawMaterial: ['rawMaterials', 'raw_materials'],
  RawMaterialMovement: ['rawMaterialMovements', 'raw_material_movements'],
  ManufacturingEntry: ['manufacturingEntries', 'manufacturing_entries'],
  ManufacturingEntryMaterial: ['manufacturingEntryMaterials', 'manufacturing_entry_materials'],
  ManufacturingRecipe: ['manufacturingRecipes', 'manufacturing_recipes'],
  ManufacturingRecipeMaterial: ['manufacturingRecipeMaterials', 'manufacturing_recipe_materials'],
  RepackEntry: ['repackEntries', 'repack_entries'],
  RepackEntryMaterial: ['repackEntryMaterials', 'repack_entry_materials'],
  RepackRecipe: ['repackRecipes', 'repack_recipes'],
  RepackRecipeMaterial: ['repackRecipeMaterials', 'repack_recipe_materials'],
  RepackWorkOrder: ['repackWorkOrders', 'repack_work_orders'],
  CustomerReview: ['customerReviews', 'customer_reviews'],
  WebsiteOrder: ['websiteOrders', 'website_orders'],
  WebsiteProduct: ['websiteProducts', 'website_products'],
  WebsiteCustomer: ['websiteCustomers', 'website_customers'],
  WebsiteAddress: ['websiteAddresses', 'website_addresses'],
  WebsiteCart: ['websiteCarts', 'website_carts'],
  WebsiteCoupon: ['websiteCoupons', 'website_coupons'],
  WebsiteEvent: ['websiteEvents', 'website_events'],
  WebsiteWishlist: ['websiteWishlists', 'website_wishlists'],
  WebsiteReferral: ['websiteReferrals', 'website_referrals'],
  WebsiteTestimonial: ['websiteTestimonials', 'website_testimonials'],
  WebsiteShippingRule: ['websiteShippingRules', 'website_shipping_rules'],
  WebsiteProductReview: ['websiteProductReviews', 'website_product_reviews'],
  WebsiteApiKey: ['websiteApiKeys', 'website_api_keys'],
  ActivityLog: ['activityLogs', 'activity_logs'],
  ApiAuditLog: ['apiAuditLogs', 'api_audit_logs'],
  MigrationHistory: ['migrationHistories', 'migration_histories'],
  MigrationDetailLog: ['migrationDetailLogs', 'migration_detail_logs'],
};

/**
 * Parse and validate an AO Core backup ZIP archive.
 */
function parseAndValidateBackupZip(zipInput) {
  if (!zipInput) {
    throw new Error('Backup file is missing.');
  }

  let zip;
  try {
    zip = new AdmZip(zipInput);
  } catch (err) {
    throw new Error(`Invalid ZIP archive: ${err.message}`);
  }

  const entry = zip.getEntry('db_backup.json');
  if (!entry) {
    throw new Error('Invalid AO Core backup: missing db_backup.json file.');
  }

  let backup;
  try {
    const raw = entry.getData().toString('utf8');
    backup = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Corrupted db_backup.json: ${err.message}`);
  }

  if (!backup || typeof backup !== 'object' || Array.isArray(backup)) {
    throw new Error('Invalid db_backup.json format: expected a JSON object.');
  }

  const meta = backup.__meta || {
    version: '1.0',
    dialect: 'unknown',
    exportedAt: null,
  };

  return { backup, meta, entries: zip.getEntries().map(e => e.entryName) };
}

/**
 * Resolve records for a Sequelize model from the backup JSON.
 * Distinguishes between a missing model and an explicitly empty array.
 */
function resolveBackupRecords(backup, modelName) {
  const candidates = [
    modelName,
    modelName.toLowerCase() + 's',
    modelName.charAt(0).toLowerCase() + modelName.slice(1),
    modelName.charAt(0).toLowerCase() + modelName.slice(1) + 's',
    ...(LEGACY_ALIASES[modelName] || []),
  ];

  // Also check case-insensitive keys
  const backupKeys = Object.keys(backup).filter(k => k !== '__meta');
  const lowerMap = new Map(backupKeys.map(k => [k.toLowerCase(), k]));

  for (const candidate of candidates) {
    if (Object.prototype.hasOwnProperty.call(backup, candidate)) {
      const val = backup[candidate];
      if (Array.isArray(val)) {
        return { found: true, records: val, keyUsed: candidate };
      }
    }
    const ciKey = lowerMap.get(candidate.toLowerCase());
    if (ciKey && Array.isArray(backup[ciKey])) {
      return { found: true, records: backup[ciKey], keyUsed: ciKey };
    }
  }

  return { found: false, records: null, keyUsed: null };
}

/**
 * Topologically sort Sequelize models by BelongsTo foreign-key dependencies.
 * Returns { insertOrder, deleteOrder }.
 */
function getDependencyOrderedModels(sequelize) {
  const modelNames = Object.keys(sequelize.models);
  const deps = new Map(); // modelName -> Set of parent modelNames it depends on
  const dependents = new Map(); // parent -> Set of child modelNames

  for (const name of modelNames) {
    deps.set(name, new Set());
    dependents.set(name, new Set());
  }

  for (const name of modelNames) {
    const model = sequelize.models[name];
    const associations = model.associations || {};
    for (const assoc of Object.values(associations)) {
      if (assoc.associationType === 'BelongsTo' && assoc.target && assoc.target.name) {
        const parentName = assoc.target.name;
        if (parentName !== name && deps.has(parentName)) {
          deps.get(name).add(parentName);
          dependents.get(parentName).add(name);
        }
      }
    }
  }

  // Kahn's algorithm
  const inDegree = new Map();
  const queue = [];
  for (const name of modelNames) {
    const deg = deps.get(name).size;
    inDegree.set(name, deg);
    if (deg === 0) queue.push(name);
  }

  const insertOrder = [];
  while (queue.length > 0) {
    const current = queue.shift();
    insertOrder.push(current);
    for (const child of dependents.get(current)) {
      const nextDeg = inDegree.get(child) - 1;
      inDegree.set(child, nextDeg);
      if (nextDeg === 0) {
        queue.push(child);
      }
    }
  }

  // Handle any remaining models involved in circular references
  if (insertOrder.length < modelNames.length) {
    const remaining = modelNames.filter(n => !insertOrder.includes(n));
    insertOrder.push(...remaining);
  }

  const deleteOrder = [...insertOrder].reverse();
  return { insertOrder, deleteOrder };
}

/**
 * Validate foreign-key integrity before writing data.
 */
async function validateForeignKeys(sequelize, modelPlans) {
  const errors = [];
  const warnings = [];
  const planMap = new Map(modelPlans.map(p => [p.modelName, p]));

  // Cache of valid parent IDs per model
  const validIdsCache = new Map();

  const getValidParentIds = async (parentName) => {
    if (validIdsCache.has(parentName)) return validIdsCache.get(parentName);
    const parentPlan = planMap.get(parentName);
    const parentModel = sequelize.models[parentName];
    const pk = parentModel?.primaryKeyAttribute || 'id';

    let idSet = new Set();
    if (parentPlan && (parentPlan.action === 'RESTORE' || parentPlan.action === 'REPLACE_EMPTY')) {
      for (const row of parentPlan.records || []) {
        if (row[pk] !== undefined && row[pk] !== null) {
          idSet.add(String(row[pk]));
        }
      }
      // If User, also include existing DB users that are preserved (e.g. current Super Admin)
      if (parentName === 'User' && parentModel) {
        const existingRows = await parentModel.findAll({ attributes: [pk], raw: true });
        for (const r of existingRows) {
          if (r[pk] !== undefined && r[pk] !== null) idSet.add(String(r[pk]));
        }
      }
    } else if (parentModel) {
      const existingRows = await parentModel.findAll({ attributes: [pk], raw: true });
      for (const r of existingRows) {
        if (r[pk] !== undefined && r[pk] !== null) idSet.add(String(r[pk]));
      }
    }
    validIdsCache.set(parentName, idSet);
    return idSet;
  };

  for (const plan of modelPlans) {
    if (plan.action !== 'RESTORE' || !plan.records || plan.records.length === 0) continue;
    const model = sequelize.models[plan.modelName];
    const associations = model.associations || {};

    for (const assoc of Object.values(associations)) {
      if (assoc.associationType !== 'BelongsTo' || !assoc.target) continue;
      const parentName = assoc.target.name;
      const fk = assoc.foreignKey;
      if (!fk || !sequelize.models[parentName]) continue;

      const parentIds = await getValidParentIds(parentName);
      let missingCount = 0;
      const sampleMissing = [];

      for (const row of plan.records) {
        const fkVal = row[fk];
        if (fkVal === undefined || fkVal === null || fkVal === '') continue;
        if (!parentIds.has(String(fkVal))) {
          missingCount++;
          if (sampleMissing.length < 3) sampleMissing.push(fkVal);
        }
      }

      if (missingCount > 0) {
        const rawAttr = model.rawAttributes?.[fk];
        const isRequired = rawAttr && rawAttr.allowNull === false;
        const msg = `${plan.modelName}.${fk} -> ${parentName}: ${missingCount} record(s) reference missing parent ID(s) [${sampleMissing.join(', ')}]`;
        if (isRequired) {
          errors.push(msg);
        } else {
          warnings.push(msg);
        }
      }
    }
  }

  return { errors, warnings };
}

/**
 * Create a pre-restore snapshot ZIP in backend/backups/.
 */
async function createPreRestoreSnapshot(sequelize) {
  const backupData = {
    __meta: {
      version: '2.0',
      dialect: sequelize.getDialect(),
      exportedAt: new Date().toISOString(),
      type: 'pre_restore_snapshot',
    },
  };

  let totalRecords = 0;
  for (const modelName of Object.keys(sequelize.models)) {
    const model = sequelize.models[modelName];
    if (typeof model.findAll !== 'function') continue;
    try {
      let rows;
      if (modelName === 'User') {
        try {
          rows = await model.scope('withPassword').findAll({ raw: true });
        } catch {
          rows = await model.findAll({ raw: true });
        }
      } else {
        rows = await model.findAll({ raw: true });
      }
      backupData[modelName] = rows;
      totalRecords += rows.length;
    } catch (err) {
      throw new Error(`Pre-restore snapshot failed while reading ${modelName}: ${err.message}`);
    }
  }

  const backupsDir = path.join(__dirname, '../backups');
  if (!fs.existsSync(backupsDir)) {
    fs.mkdirSync(backupsDir, { recursive: true });
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const snapshotFileName = `pre_restore_snapshot_${timestamp}.zip`;
  const snapshotPath = path.join(backupsDir, snapshotFileName);

  const zip = new AdmZip();
  zip.addFile('db_backup.json', Buffer.from(JSON.stringify(backupData, null, 2), 'utf8'));
  zip.writeZip(snapshotPath);

  return { snapshotPath, snapshotFileName, totalRecords };
}

/**
 * Perform a dry-run analysis of a backup ZIP against the live database.
 */
async function dryRunRestore(sequelize, zipInput, options = {}) {
  const dialect = sequelize.getDialect();
  if (!SUPPORTED_DIALECTS.includes(dialect)) {
    throw new Error(`Unsupported database dialect: ${dialect}`);
  }

  const { backup, meta, entries } = parseAndValidateBackupZip(zipInput);
  const allowEmptyModels = new Set(options.allowEmptyModels || []);
  const { insertOrder, deleteOrder } = getDependencyOrderedModels(sequelize);

  const modelPlans = [];
  for (const modelName of insertOrder) {
    const model = sequelize.models[modelName];
    const existingCount = await model.count();
    const resolved = resolveBackupRecords(backup, modelName);

    let action = 'NO_OP';
    let reason = '';

    if (!resolved.found) {
      action = existingCount > 0 ? 'PRESERVE_MISSING' : 'NO_OP';
      reason = 'Model missing from backup; existing records will be preserved.';
    } else if (resolved.records.length === 0) {
      if (existingCount > 0) {
        if (allowEmptyModels.has(modelName)) {
          action = 'REPLACE_EMPTY';
          reason = 'Backup has 0 records; explicitly confirmed to clear existing records.';
        } else {
          action = 'PRESERVE_EMPTY';
          reason = 'Backup has 0 records; existing records will be preserved unless explicitly confirmed.';
        }
      } else {
        action = 'NO_OP';
        reason = 'Both backup and database have 0 records.';
      }
    } else {
      action = 'RESTORE';
      reason = `Will restore ${resolved.records.length} record(s) from key "${resolved.keyUsed}".`;
    }

    modelPlans.push({
      modelName,
      existingCount,
      backupCount: resolved.found ? resolved.records.length : null,
      foundInBackup: resolved.found,
      keyUsed: resolved.keyUsed,
      action,
      reason,
      records: resolved.records,
    });
  }

  const fkValidation = await validateForeignKeys(sequelize, modelPlans);

  return {
    valid: fkValidation.errors.length === 0,
    dialect,
    backupMeta: meta,
    zipEntries: entries,
    insertOrder,
    deleteOrder,
    fkErrors: fkValidation.errors,
    fkWarnings: fkValidation.warnings,
    models: modelPlans.map(({ records, ...summary }) => summary),
    _internalPlans: modelPlans,
  };
}

/**
 * Reset PostgreSQL SERIAL / IDENTITY sequences after explicit-ID bulkCreate.
 */
async function resetPostgresSequences(sequelize, modelNames, opt) {
  for (const modelName of modelNames) {
    const model = sequelize.models[modelName];
    if (!model) continue;
    const pk = model.primaryKeyAttribute;
    if (!pk) continue;
    const rawAttr = model.rawAttributes?.[pk];
    if (!rawAttr || !rawAttr.autoIncrement) continue;

    const tableName = model.getTableName();
    const quotedTable = typeof tableName === 'object'
      ? `"${tableName.schema}"."${tableName.tableName}"`
      : `"${tableName}"`;
    const colName = rawAttr.field || pk;

    try {
      await sequelize.query(
        `SELECT setval(pg_get_serial_sequence('${quotedTable}', '${colName}'), COALESCE((SELECT MAX("${colName}") FROM ${quotedTable}), 1), true);`,
        opt
      );
    } catch (seqErr) {
      // Non-fatal if table has no sequence (e.g. UUID PK)
      console.warn(`[safeRestore] Sequence reset skipped for ${modelName}.${colName}:`, seqErr.message);
    }
  }
}

/**
 * Execute a safe, dialect-aware, transaction-backed database restore.
 */
async function executeSafeRestore(sequelize, zipInput, reqUser, options = {}) {
  if (options.confirmRestore !== true && options.confirmRestore !== 'true') {
    throw new Error('Explicit Super Admin confirmation (confirmRestore=true) is required before executing restore.');
  }

  const dryRun = await dryRunRestore(sequelize, zipInput, options);
  if (!dryRun.valid) {
    const err = new Error(`Foreign-key validation failed: ${dryRun.fkErrors.join('; ')}`);
    err.fkErrors = dryRun.fkErrors;
    throw err;
  }

  const dialect = sequelize.getDialect();
  const logs = [];
  const log = (msg) => {
    const entry = `[${new Date().toISOString()}] ${msg}`;
    logs.push(entry);
    console.log(`[safeRestore] ${msg}`);
  };

  log(`Starting safe restore on dialect: ${dialect}`);

  // 1. Pre-restore snapshot
  const snapshot = await createPreRestoreSnapshot(sequelize);
  log(`Pre-restore snapshot saved: ${snapshot.snapshotFileName} (${snapshot.totalRecords} records)`);

  const planMap = new Map(dryRun._internalPlans.map(p => [p.modelName, p]));
  const modelsToClear = dryRun.deleteOrder.filter(name => {
    const p = planMap.get(name);
    return p && (p.action === 'RESTORE' || p.action === 'REPLACE_EMPTY');
  });
  const modelsToInsert = dryRun.insertOrder.filter(name => {
    const p = planMap.get(name);
    return p && p.action === 'RESTORE' && p.records && p.records.length > 0;
  });

  // 2. Dialect-specific FK handling & Transaction
  const useTransaction = dialect !== 'sqlite';
  if (dialect === 'sqlite') {
    await sequelize.query('PRAGMA foreign_keys = OFF;');
    log('SQLite PRAGMA foreign_keys = OFF');
  }

  const t = useTransaction ? await sequelize.transaction() : null;
  const opt = t ? { transaction: t } : {};

  try {
    if (dialect === 'mysql' || dialect === 'mariadb') {
      await sequelize.query('SET FOREIGN_KEY_CHECKS = 0;', opt);
      log('MySQL SET FOREIGN_KEY_CHECKS = 0');
    }

    // 3. Clear tables in reverse dependency order (children first)
    for (const modelName of modelsToClear) {
      const model = sequelize.models[modelName];
      if (modelName === 'User' && reqUser?.id) {
        await model.destroy({
          where: { id: { [Op.ne]: reqUser.id } },
          force: true,
          ...opt,
        });
        log(`Cleared ${modelName} (preserved active Super Admin ID ${reqUser.id})`);
      } else {
        await model.destroy({ where: {}, force: true, ...opt });
        log(`Cleared ${modelName}`);
      }
    }

    // 4. Insert records in dependency order (parents first)
    const restoredCounts = {};
    for (const modelName of modelsToInsert) {
      const model = sequelize.models[modelName];
      const plan = planMap.get(modelName);
      let rowsToInsert = plan.records;

      if (modelName === 'User' && reqUser?.id) {
        rowsToInsert = rowsToInsert.filter(u => String(u.id) !== String(reqUser.id));
      }

      if (rowsToInsert.length > 0) {
        const CHUNK_SIZE = 500;
        for (let i = 0; i < rowsToInsert.length; i += CHUNK_SIZE) {
          const chunk = rowsToInsert.slice(i, i + CHUNK_SIZE);
          await model.bulkCreate(chunk, { ...opt, validate: false });
        }
        restoredCounts[modelName] = rowsToInsert.length;
        log(`Inserted ${rowsToInsert.length} record(s) into ${modelName}`);
      }
    }

    // 5. Reset PostgreSQL sequences
    if (dialect === 'postgres') {
      await resetPostgresSequences(sequelize, modelsToInsert, opt);
      log('PostgreSQL sequences synchronized');
    }

    if (dialect === 'mysql' || dialect === 'mariadb') {
      await sequelize.query('SET FOREIGN_KEY_CHECKS = 1;', opt);
      log('MySQL SET FOREIGN_KEY_CHECKS = 1');
    }

    if (t) {
      await t.commit();
      log('Transaction committed successfully');
    }

    if (dialect === 'sqlite') {
      await sequelize.query('PRAGMA foreign_keys = ON;');
      log('SQLite PRAGMA foreign_keys = ON');
    }

    return {
      success: true,
      dialect,
      snapshotFileName: snapshot.snapshotFileName,
      restoredCounts,
      preservedModels: dryRun.models
        .filter(m => m.action === 'PRESERVE_MISSING' || m.action === 'PRESERVE_EMPTY')
        .map(m => ({ modelName: m.modelName, action: m.action, existingCount: m.existingCount })),
      logs,
    };
  } catch (err) {
    if (t) {
      try {
        await t.rollback();
        log(`Transaction rolled back due to error: ${err.message}`);
      } catch (rbErr) {
        log(`Rollback warning: ${rbErr.message}`);
      }
    }
    if (dialect === 'sqlite') {
      try {
        await sequelize.query('PRAGMA foreign_keys = ON;');
      } catch (_) {}
    }
    err.snapshotFileName = snapshot.snapshotFileName;
    err.logs = logs;
    throw err;
  }
}

module.exports = {
  parseAndValidateBackupZip,
  resolveBackupRecords,
  getDependencyOrderedModels,
  validateForeignKeys,
  createPreRestoreSnapshot,
  dryRunRestore,
  executeSafeRestore,
};
