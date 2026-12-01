-- =============================================================================
-- FOOD INVENTORY SYSTEM: CPANEL DATABASE MIGRATION SYNC (Up to 2026-11-29)
-- Safe to run in phpMyAdmin on MariaDB (quanusse_iskon)
-- =============================================================================

SET FOREIGN_KEY_CHECKS = 0;

-- 1. Add `EVENT_CREATOR` role to `User` table
ALTER TABLE `User` 
    MODIFY `role` ENUM('ADMIN', 'EXECUTOR', 'EVENT_CREATOR') NOT NULL;

-- 2. Add Stock Type (`CHARITY`, `EXPENSE`) & Donor Attribution to `StockLot`
ALTER TABLE `StockLot`
    ADD COLUMN IF NOT EXISTS `stockType` ENUM('CHARITY', 'EXPENSE') NULL,
    ADD COLUMN IF NOT EXISTS `donorName` VARCHAR(200) NULL;

CREATE INDEX IF NOT EXISTS `StockLot_stockType_idx` ON `StockLot` (`stockType`);

-- 3. Create `EventExpense` table
CREATE TABLE IF NOT EXISTS `EventExpense` (
    `id` CHAR(36) NOT NULL,
    `eventId` CHAR(36) NOT NULL,
    `category` VARCHAR(50) NOT NULL,
    `description` VARCHAR(255) NOT NULL,
    `amount` DECIMAL(14, 2) NOT NULL,
    `expenseDate` DATE NOT NULL,
    `reference` VARCHAR(100) NULL,
    `notes` TEXT NULL,
    `createdBy` CHAR(36) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    INDEX `EventExpense_eventId_idx` (`eventId`),
    INDEX `EventExpense_category_idx` (`category`),
    INDEX `EventExpense_expenseDate_idx` (`expenseDate`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 4. Add Foreign Keys for `EventExpense` (safe/idempotent on all MySQL & MariaDB versions)
SET @fk1 := (
    SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'EventExpense'
      AND CONSTRAINT_NAME = 'EventExpense_eventId_fkey'
);
SET @sql1 := IF(@fk1 = 0, 'ALTER TABLE `EventExpense` ADD CONSTRAINT `EventExpense_eventId_fkey` FOREIGN KEY (`eventId`) REFERENCES `Event`(`id`) ON DELETE CASCADE ON UPDATE CASCADE', 'SELECT 1');
PREPARE stmt1 FROM @sql1;
EXECUTE stmt1;
DEALLOCATE PREPARE stmt1;

SET @fk2 := (
    SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE()
      AND TABLE_NAME = 'EventExpense'
      AND CONSTRAINT_NAME = 'EventExpense_createdBy_fkey'
);
SET @sql2 := IF(@fk2 = 0, 'ALTER TABLE `EventExpense` ADD CONSTRAINT `EventExpense_createdBy_fkey` FOREIGN KEY (`createdBy`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE', 'SELECT 1');
PREPARE stmt2 FROM @sql2;
EXECUTE stmt2;
DEALLOCATE PREPARE stmt2;

-- 5. Sync & populate Inventory cache from active StockLots (fixes 0 quantity display)
INSERT INTO `Inventory` (`id`, `foodItemId`, `currentQuantity`, `updatedAt`)
SELECT 
    UUID() AS `id`,
    sl.foodItemId,
    COALESCE(SUM(sl.quantityRemaining), 0) AS `currentQuantity`,
    NOW(3) AS `updatedAt`
FROM `StockLot` sl
WHERE sl.status IN ('AVAILABLE', 'PARTIALLY_CONSUMED')
GROUP BY sl.foodItemId
ON DUPLICATE KEY UPDATE 
    `currentQuantity` = VALUES(`currentQuantity`),
    `updatedAt` = NOW(3);

-- 6. Create UserPermission table for dynamic granular permissions
CREATE TABLE IF NOT EXISTS `UserPermission` (
    `id` CHAR(36) NOT NULL,
    `userId` CHAR(36) NOT NULL,
    `permission` VARCHAR(100) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE INDEX `UserPermission_userId_permission_key` (`userId`, `permission`),
    INDEX `UserPermission_userId_idx` (`userId`),
    PRIMARY KEY (`id`),
    CONSTRAINT `UserPermission_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 7. Sync _prisma_migrations table
INSERT IGNORE INTO `_prisma_migrations` (`id`, `checksum`, `finished_at`, `migration_name`, `logs`, `rolled_back_at`, `started_at`, `applied_steps_count`)
VALUES
  ('3e82f1a4-adc9-4721-99c4-d4b4fac72596', 'cf98d6244e75501d27f43f5c97d62e1b59d49caf48bdb7661a534ea7648b1dce', '2026-11-20 15:15:48.971', '20261120143800_add_donation_to_event', NULL, NULL, '2026-11-20 15:15:48.971', 1),
  ('2db6848d-c9b6-457d-a1c3-e8a77d6bf7b4', 'ff9f6268496e5e37815de7acb096a2340a3bf514ac5604d49e372873190548ab', '2026-11-20 15:15:48.976', '20261120150000_remove_event_end_time', NULL, NULL, '2026-11-20 15:15:48.976', 1),
  ('1fe2bd66-4770-4b30-acdc-2e2e53551f92', 'd202466785b9eda5e88fd8761e92da35959d82486b7b972c1ea4b9692ef229a0', '2026-11-20 15:15:48.976', '20261120160000_add_dispatch_to_event', NULL, NULL, '2026-11-20 15:15:48.976', 1),
  ('d8ace962-b143-48fd-a14d-805a78a2fe0f', '258c4b43651babde6077f4290c7b3f1b36c4b80310026ce8734f24ceab17b54f', '2026-11-20 15:15:48.977', '20261120170000_add_vendors', NULL, NULL, '2026-11-20 15:15:48.977', 1),
  ('d1534642-d8ba-470f-8f35-cd1ca98133f3', '2c1a4758913e1ab0d1797662b7ca8bfa3c630258d013629a34a955ce94c860ba', '2026-11-20 15:15:48.977', '20261120180000_add_event_dish_quantity', NULL, NULL, '2026-11-20 15:15:48.977', 1),
  ('24ea38c2-e66b-44f5-b964-1002d82d5eb1', '9962e1a4eb6705ac3c046b46f2bf86a16095c7f5a828886cbad9a00b9b75ee2c', '2026-11-20 15:15:48.977', '20261120190000_add_event_type_and_contact', NULL, NULL, '2026-11-20 15:15:48.977', 1),
  ('d8fcdb78-3f89-4c58-a150-65ce1efad69a', '44455ad3fd2793257a2c1c90ec35f3ff826d51825551681eab360ea505b34778', '2026-11-20 15:15:48.978', '20261120195000_add_event_tr_number', NULL, NULL, '2026-11-20 15:15:48.978', 1),
  ('9d2a84d9-1000-4688-b4ae-7820899e9312', 'd325ebab64733112040e43d90e2b925e0b70ddec69942f54e19247bd929067cf', '2026-11-20 15:15:48.978', '20261120200000_add_event_donation_type', NULL, NULL, '2026-11-20 15:15:48.978', 1),
  ('e16e7506-2fb6-4a1b-8356-bde72a1b68d4', 'be0e27b5eb0f7a714a48d471dc26448467e0fba8b73d5792aee308c611d83b5d', '2026-11-20 15:15:48.979', '20261120210000_add_fifo_stock_lots', NULL, NULL, '2026-11-20 15:15:48.979', 1),
  ('c490a1f2-1234-4567-89ab-202611251200', '1e2b6735a667579197bee35880cf1b179bdfdb9240e7f888ebee09f0c110dbef', '2026-11-25 14:15:00.000', '20261125120000_add_stock_type_and_event_expenses', NULL, NULL, '2026-11-25 14:15:00.000', 1),
  ('d501b2e3-2345-5678-90bc-202611251300', 'e30676c9c32f8f256abe6674c9b4b5a53affea0de56d54b94a6b0b424227d94d', '2026-11-25 14:15:00.000', '20261125130000_add_stock_lot_donor_name', NULL, NULL, '2026-11-25 14:15:00.000', 1),
  ('e612c3f4-3456-6789-01cd-202611251400', '1a6a45bbb617426e2d17df27788ff267f703ec492066aa0ebe8871123d095b88', '2026-11-25 14:15:00.000', '20261125140000_add_event_creator_role', NULL, NULL, '2026-11-25 14:15:00.000', 1),
  ('f723d4e5-4567-7890-12de-202611291325', '3a072c420be98a4c80c4079234628ce1f4cc76f61ef36a29effd61cd8b42a1a0', '2026-11-29 13:25:00.000', '20261129132500_return_lifo_cost_preservation', NULL, NULL, '2026-11-29 13:25:00.000', 1),
  ('a834e5f6-5678-8901-23ef-202611291430', '0217a53b0f614431763a56206286262b75f1d239ee1ca9f0311a7a43b41af427', '2026-11-29 14:30:00.000', '20261129143000_reconcile_event_issue_links', NULL, NULL, '2026-11-29 14:30:00.000', 1);

-- 8. Material Return Cost Preservation, Returned Stock Priority & LIFO Consumption
ALTER TABLE `InventoryTransaction`
    ADD COLUMN IF NOT EXISTS `sourceBatchNumber` VARCHAR(50) NULL,
    ADD COLUMN IF NOT EXISTS `eventId` CHAR(36) NULL,
    ADD COLUMN IF NOT EXISTS `issuedQty` DECIMAL(12, 3) NULL,
    ADD COLUMN IF NOT EXISTS `returnedQty` DECIMAL(12, 3) NULL,
    ADD COLUMN IF NOT EXISTS `approvedQty` DECIMAL(12, 3) NULL,
    ADD COLUMN IF NOT EXISTS `approvedBy` VARCHAR(191) NULL;

CREATE INDEX IF NOT EXISTS `InventoryTransaction_eventId_idx` ON `InventoryTransaction` (`eventId`);

ALTER TABLE `StockLot`
    ADD COLUMN IF NOT EXISTS `consumptionPriority` INT NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS `isReturnedStock` BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS `originalLotId` CHAR(36) NULL,
    ADD COLUMN IF NOT EXISTS `originalIssueTransactionId` CHAR(36) NULL,
    ADD COLUMN IF NOT EXISTS `returnTransactionId` CHAR(36) NULL,
    ADD COLUMN IF NOT EXISTS `materialReturnId` CHAR(36) NULL,
    ADD COLUMN IF NOT EXISTS `approvedById` CHAR(36) NULL,
    ADD COLUMN IF NOT EXISTS `approvedAt` DATETIME(3) NULL;

CREATE INDEX IF NOT EXISTS `StockLot_consumption_idx` ON `StockLot` (`foodItemId`, `status`, `consumptionPriority`, `receivedDate`, `createdAt`);
CREATE INDEX IF NOT EXISTS `StockLot_originalLotId_idx` ON `StockLot` (`originalLotId`);
CREATE INDEX IF NOT EXISTS `StockLot_materialReturnId_idx` ON `StockLot` (`materialReturnId`);

SET @fk3 := (
    SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'StockLot' AND CONSTRAINT_NAME = 'StockLot_approvedById_fkey'
);
SET @sql3 := IF(@fk3 = 0, 'ALTER TABLE `StockLot` ADD CONSTRAINT `StockLot_approvedById_fkey` FOREIGN KEY (`approvedById`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE', 'SELECT 1');
PREPARE stmt3 FROM @sql3; EXECUTE stmt3; DEALLOCATE PREPARE stmt3;

SET @fk4 := (
    SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'StockLot' AND CONSTRAINT_NAME = 'StockLot_originalLotId_fkey'
);
SET @sql4 := IF(@fk4 = 0, 'ALTER TABLE `StockLot` ADD CONSTRAINT `StockLot_originalLotId_fkey` FOREIGN KEY (`originalLotId`) REFERENCES `StockLot`(`id`) ON DELETE SET NULL ON UPDATE CASCADE', 'SELECT 1');
PREPARE stmt4 FROM @sql4; EXECUTE stmt4; DEALLOCATE PREPARE stmt4;

ALTER TABLE `MaterialReturn`
    ADD COLUMN IF NOT EXISTS `reviewedById` CHAR(36) NULL,
    ADD COLUMN IF NOT EXISTS `rejectionReason` TEXT NULL,
    ADD COLUMN IF NOT EXISTS `adminRemarks` TEXT NULL,
    ADD COLUMN IF NOT EXISTS `totalEstimatedValue` DECIMAL(14, 2) NULL,
    ADD COLUMN IF NOT EXISTS `totalApprovedValue` DECIMAL(14, 2) NULL;

SET @fk5 := (
    SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'MaterialReturn' AND CONSTRAINT_NAME = 'MaterialReturn_reviewedById_fkey'
);
SET @sql5 := IF(@fk5 = 0, 'ALTER TABLE `MaterialReturn` ADD CONSTRAINT `MaterialReturn_reviewedById_fkey` FOREIGN KEY (`reviewedById`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE', 'SELECT 1');
PREPARE stmt5 FROM @sql5; EXECUTE stmt5; DEALLOCATE PREPARE stmt5;

ALTER TABLE `MaterialReturnItem`
    ADD COLUMN IF NOT EXISTS `consumedQuantity` DECIMAL(12, 3) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS `originalUnitCost` DECIMAL(12, 2) NULL,
    ADD COLUMN IF NOT EXISTS `estimatedReturnValue` DECIMAL(14, 2) NULL,
    ADD COLUMN IF NOT EXISTS `approvedReturnValue` DECIMAL(14, 2) NULL,
    ADD COLUMN IF NOT EXISTS `originalLotId` CHAR(36) NULL,
    ADD COLUMN IF NOT EXISTS `originalIssueTransactionId` CHAR(36) NULL;

-- 9. Reconcile historical InventoryTransaction and StockAllocation event links (no duplicate deductions)
UPDATE `InventoryTransaction` it
INNER JOIN `Event` e ON e.`id` = it.`referenceId`
SET
    it.`eventId` = it.`referenceId`,
    it.`issuedQty` = COALESCE(it.`issuedQty`, it.`quantity`)
WHERE it.`transactionType` = 'STOCK_OUT'
  AND it.`referenceType` = 'EVENT'
  AND it.`eventId` IS NULL;

UPDATE `InventoryTransaction` it
INNER JOIN `MaterialRequest` mr ON mr.`id` = it.`referenceId`
SET
    it.`eventId` = mr.`eventId`,
    it.`issuedQty` = COALESCE(it.`issuedQty`, it.`quantity`)
WHERE it.`transactionType` = 'STOCK_OUT'
  AND it.`referenceType` = 'MATERIAL_REQUEST_ISSUE'
  AND it.`eventId` IS NULL;

UPDATE `InventoryTransaction` it
INNER JOIN `StockLot` sl ON sl.`id` = it.`stockLotId`
SET it.`sourceBatchNumber` = sl.`lotNumber`
WHERE it.`stockLotId` IS NOT NULL
  AND it.`sourceBatchNumber` IS NULL;

UPDATE `StockAllocation` sa
INNER JOIN `InventoryTransaction` it ON it.`id` = sa.`transactionId`
SET sa.`eventId` = it.`eventId`
WHERE sa.`eventId` IS NULL
  AND it.`eventId` IS NOT NULL;

SET FOREIGN_KEY_CHECKS = 1;
