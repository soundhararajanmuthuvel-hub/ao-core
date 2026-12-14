const {
  parseAndValidateBackupZip,
  resolveBackupRecords,
  getDependencyOrderedModels,
  createPreRestoreSnapshot,
} = require('./safeRestore');

const DEFAULT_SELECTIVE_MODELS = ['Customer', 'Invoice', 'InvoiceItem', 'Payment'];

const BUSINESS_IDENTIFIERS = {
  Customer: ['phone', 'email', 'customerCode'],
  Invoice: ['invoiceNumber'],
  Payment: ['paymentNumber'],
  InvoiceItem: [],
};

/**
 * Check if a backup record is older than an existing production record.
 */
function isBackupOlder(backupRow, existingRow) {
  if (!backupRow?.updatedAt || !existingRow?.updatedAt) return false;
  const bTime = new Date(backupRow.updatedAt).getTime();
  const eTime = new Date(existingRow.updatedAt).getTime();
  return !Number.isNaN(bTime) && !Number.isNaN(eTime) && eTime > bTime;
}

/**
 * Find matching existing record by PK or business identifiers.
 */
function findMatchingExisting(row, existingById, existingByBiz, bizFields) {
  if (row.id !== undefined && row.id !== null && existingById.has(String(row.id))) {
    return { match: existingById.get(String(row.id)), matchedBy: 'id' };
  }
  for (const field of bizFields) {
    const val = row[field];
    if (val !== undefined && val !== null && String(val).trim() !== '') {
      const key = `${field}:${String(val).trim().toLowerCase()}`;
      if (existingByBiz.has(key)) {
        return { match: existingByBiz.get(key), matchedBy: field };
      }
    }
  }
  return { match: null, matchedBy: null };
}

/**
 * Dry-run analysis for selective historical recovery.
 * Never truncates, never deletes, never disables FK constraints.
 */
async function dryRunSelectiveRestore(sequelize, zipInput, options = {}) {
  const dialect = sequelize.getDialect();
  const { backup, meta } = parseAndValidateBackupZip(zipInput);
  const requestedModels = Array.isArray(options.targetModels) && options.targetModels.length > 0
    ? options.targetModels
    : DEFAULT_SELECTIVE_MODELS;

  const { insertOrder } = getDependencyOrderedModels(sequelize);
  const orderedTargets = insertOrder.filter(m => requestedModels.includes(m));
  for (const m of requestedModels) {
    if (!orderedTargets.includes(m) && sequelize.models[m]) {
      orderedTargets.push(m);
    }
  }

  const modelSummaries = [];
  const plannedInsertsByModel = new Map(); // modelName -> Set of IDs to be inserted
  const existingIdsByModel = new Map();    // modelName -> Set of existing IDs
  const fkErrors = [];
  const fkWarnings = [];
  const conflicts = [];

  for (const modelName of orderedTargets) {
    const model = sequelize.models[modelName];
    if (!model) continue;

    const resolved = resolveBackupRecords(backup, modelName);
    const existingRows = await model.findAll({ raw: true });
    const existingById = new Map();
    const existingByBiz = new Map();
    const bizFields = BUSINESS_IDENTIFIERS[modelName] || [];

    for (const ex of existingRows) {
      if (ex.id !== undefined && ex.id !== null) {
        existingById.set(String(ex.id), ex);
      }
      for (const field of bizFields) {
        const val = ex[field];
        if (val !== undefined && val !== null && String(val).trim() !== '') {
          existingByBiz.set(`${field}:${String(val).trim().toLowerCase()}`, ex);
        }
      }
    }
    existingIdsByModel.set(modelName, new Set(existingById.keys()));

    const counts = { INSERT: 0, SKIP: 0, MERGE: 0, CONFLICT: 0 };
    const toInsert = [];
    const toMerge = [];

    if (resolved.found && Array.isArray(resolved.records)) {
      for (const row of resolved.records) {
        const { match, matchedBy } = findMatchingExisting(row, existingById, existingByBiz, bizFields);
        if (!match) {
          counts.INSERT++;
          toInsert.push(row);
        } else if (matchedBy === 'id') {
          if (isBackupOlder(row, match)) {
            counts.SKIP++;
          } else if (options.allowMerge === true) {
            counts.MERGE++;
            toMerge.push({ row, targetId: match.id });
          } else {
            counts.SKIP++;
          }
        } else {
          // Business identifier matched a different PK
          counts.CONFLICT++;
          conflicts.push({
            modelName,
            matchedBy,
            backupId: row.id,
            existingId: match.id,
            value: row[matchedBy],
            reason: `Business identifier ${matchedBy}="${row[matchedBy]}" already exists on ID ${match.id} (backup ID ${row.id}). Existing record preserved.`,
          });
        }
      }
    }

    const insertIdSet = new Set(toInsert.map(r => String(r.id)).filter(Boolean));
    plannedInsertsByModel.set(modelName, insertIdSet);

    modelSummaries.push({
      modelName,
      foundInBackup: resolved.found,
      existingCount: existingRows.length,
      backupCount: resolved.found ? resolved.records.length : 0,
      actions: counts,
      _toInsert: toInsert,
      _toMerge: toMerge,
    });
  }

  // Validate FK dependencies for all records that will be inserted
  // In PostgreSQL, ANY non-null FK value must exist in the parent table.
  // Orphan records with missing parent IDs are classified as skipped/conflict and excluded from _toInsert.
  const dependencyStats = {};

  for (const summary of modelSummaries) {
    const model = sequelize.models[summary.modelName];
    const associations = model.associations || {};
    const validRecords = [];
    let missingProductRefs = 0;
    let missingInvoiceRefs = 0;
    let skippedOrphans = 0;

    const fkChecks = [];
    for (const assoc of Object.values(associations)) {
      if (assoc.associationType !== 'BelongsTo' || !assoc.target) continue;
      const parentName = assoc.target.name;
      const fk = assoc.foreignKey;
      const parentModel = sequelize.models[parentName];
      if (!fk || !parentModel) continue;

      let parentIds = existingIdsByModel.get(parentName);
      if (!parentIds) {
        const pRows = await parentModel.findAll({ attributes: [parentModel.primaryKeyAttribute || 'id'], raw: true });
        parentIds = new Set(pRows.map(r => String(r[parentModel.primaryKeyAttribute || 'id'])));
        existingIdsByModel.set(parentName, parentIds);
      }
      const plannedParentIds = plannedInsertsByModel.get(parentName) || new Set();
      fkChecks.push({ parentName, fk, parentIds, plannedParentIds });
    }

    for (const row of summary._toInsert) {
      let rowOrphan = false;
      const missingReasons = [];

      for (const { parentName, fk, parentIds, plannedParentIds } of fkChecks) {
        const fkVal = row[fk];
        if (fkVal === undefined || fkVal === null || fkVal === '') continue;
        const key = String(fkVal);
        if (!parentIds.has(key) && !plannedParentIds.has(key)) {
          rowOrphan = true;
          missingReasons.push(`${fk}=${fkVal} (missing ${parentName})`);
          if (parentName === 'Product') missingProductRefs++;
          if (parentName === 'Invoice') missingInvoiceRefs++;
        }
      }

      if (rowOrphan) {
        skippedOrphans++;
        summary.actions.INSERT = Math.max(0, summary.actions.INSERT - 1);
        summary.actions.SKIP++;
        if (row.id !== undefined && row.id !== null) {
          plannedInsertsByModel.get(summary.modelName)?.delete(String(row.id));
        }
        fkWarnings.push(`${summary.modelName} ID ${row.id ?? 'N/A'} skipped: ${missingReasons.join(', ')}`);
      } else {
        validRecords.push(row);
      }
    }

    summary._toInsert = validRecords;
    summary.dependencyReport = {
      totalInBackup: summary.backupCount,
      eligibleForInsert: validRecords.length,
      missingProductRefs,
      missingInvoiceRefs,
      skippedOrphans,
    };
    dependencyStats[summary.modelName] = summary.dependencyReport;
  }

  return {
    valid: fkErrors.length === 0,
    mode: 'selective_historical_recovery',
    dialect,
    backupMeta: meta,
    targetModels: orderedTargets,
    fkErrors,
    fkWarnings,
    conflicts,
    dependencyStats,
    models: modelSummaries.map(({ _toInsert, _toMerge, ...pub }) => pub),
    _internalSummaries: modelSummaries,
  };
}

/**
 * Execute selective historical recovery inside a PostgreSQL-compatible transaction.
 * Never truncates tables, never deletes existing records, never disables FK constraints.
 */
async function executeSelectiveRestore(sequelize, zipInput, reqUser, options = {}) {
  if (options.confirmSelectiveRestore !== true && options.confirmSelectiveRestore !== 'true') {
    throw new Error('Explicit Super Admin approval (confirmSelectiveRestore=true) is required.');
  }

  const dryRun = await dryRunSelectiveRestore(sequelize, zipInput, options);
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
    console.log(`[selectiveRestore] ${msg}`);
  };

  log(`Starting selective historical recovery on dialect: ${dialect}`);

  // 1. Pre-import snapshot
  const snapshot = await createPreRestoreSnapshot(sequelize);
  log(`Pre-import snapshot saved: ${snapshot.snapshotFileName} (${snapshot.totalRecords} records)`);

  const t = await sequelize.transaction();
  const opt = { transaction: t };

  try {
    const insertedCounts = {};
    const skippedCounts = {};

    for (const summary of dryRun._internalSummaries) {
      const model = sequelize.models[summary.modelName];
      skippedCounts[summary.modelName] = summary.actions.SKIP + summary.actions.CONFLICT;

      if (summary._toInsert.length > 0) {
        const CHUNK_SIZE = 500;
        for (let i = 0; i < summary._toInsert.length; i += CHUNK_SIZE) {
          const chunk = summary._toInsert.slice(i, i + CHUNK_SIZE);
          await model.bulkCreate(chunk, { ...opt, validate: false });
        }
        insertedCounts[summary.modelName] = summary._toInsert.length;
        log(`Inserted ${summary._toInsert.length} record(s) into ${summary.modelName} (skipped ${skippedCounts[summary.modelName]})`);
      } else {
        insertedCounts[summary.modelName] = 0;
        log(`No new records to insert for ${summary.modelName} (skipped ${skippedCounts[summary.modelName]})`);
      }
    }

    // Synchronize PostgreSQL sequences
    if (dialect === 'postgres') {
      for (const summary of dryRun._internalSummaries) {
        if ((insertedCounts[summary.modelName] || 0) === 0) continue;
        const model = sequelize.models[summary.modelName];
        const pk = model.primaryKeyAttribute;
        const rawAttr = model.rawAttributes?.[pk];
        if (!pk || !rawAttr?.autoIncrement) continue;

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
          log(`Sequence sync skipped for ${summary.modelName}: ${seqErr.message}`);
        }
      }
    }

    // Post-import verification inside transaction
    const verification = {};
    for (const summary of dryRun._internalSummaries) {
      const model = sequelize.models[summary.modelName];
      verification[summary.modelName] = await model.count(opt);
    }

    await t.commit();
    log('Selective historical recovery committed successfully');

    return {
      success: true,
      mode: 'selective_historical_recovery',
      dialect,
      snapshotFileName: snapshot.snapshotFileName,
      insertedCounts,
      skippedCounts,
      conflicts: dryRun.conflicts,
      verification,
      logs,
    };
  } catch (err) {
    try {
      await t.rollback();
      log(`Transaction rolled back due to error: ${err.message}`);
    } catch (rbErr) {
      log(`Rollback warning: ${rbErr.message}`);
    }
    err.snapshotFileName = snapshot.snapshotFileName;
    err.logs = logs;
    throw err;
  }
}

module.exports = {
  DEFAULT_SELECTIVE_MODELS,
  dryRunSelectiveRestore,
  executeSelectiveRestore,
};
