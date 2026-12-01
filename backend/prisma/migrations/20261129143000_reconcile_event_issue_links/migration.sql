-- Reconcile historical InventoryTransaction and StockAllocation event links without duplicating stock deductions.

-- 1. Backfill eventId and issuedQty on direct EVENT Stock-Out rows missing eventId.
UPDATE `InventoryTransaction` it
INNER JOIN `Event` e ON e.`id` = it.`referenceId`
SET
  it.`eventId` = it.`referenceId`,
  it.`issuedQty` = COALESCE(it.`issuedQty`, it.`quantity`)
WHERE it.`transactionType` = 'STOCK_OUT'
  AND it.`referenceType` = 'EVENT'
  AND it.`eventId` IS NULL;

-- 2. Backfill eventId and issuedQty on Material Request Issue Stock-Out rows missing eventId.
UPDATE `InventoryTransaction` it
INNER JOIN `MaterialRequest` mr ON mr.`id` = it.`referenceId`
SET
  it.`eventId` = mr.`eventId`,
  it.`issuedQty` = COALESCE(it.`issuedQty`, it.`quantity`)
WHERE it.`transactionType` = 'STOCK_OUT'
  AND it.`referenceType` = 'MATERIAL_REQUEST_ISSUE'
  AND it.`eventId` IS NULL;

-- 3. Backfill sourceBatchNumber on lot-backed transactions where missing.
UPDATE `InventoryTransaction` it
INNER JOIN `StockLot` sl ON sl.`id` = it.`stockLotId`
SET it.`sourceBatchNumber` = sl.`lotNumber`
WHERE it.`stockLotId` IS NOT NULL
  AND it.`sourceBatchNumber` IS NULL;

-- 4. Backfill StockAllocation.eventId from the linked InventoryTransaction when missing.
UPDATE `StockAllocation` sa
INNER JOIN `InventoryTransaction` it ON it.`id` = sa.`transactionId`
SET sa.`eventId` = it.`eventId`
WHERE sa.`eventId` IS NULL
  AND it.`eventId` IS NOT NULL;
