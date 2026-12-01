-- Material Return Cost Preservation, Returned Stock Priority & LIFO Consumption
ALTER TABLE `InventoryTransaction`
    ADD COLUMN `sourceBatchNumber` VARCHAR(50) NULL,
    ADD COLUMN `eventId` CHAR(36) NULL,
    ADD COLUMN `issuedQty` DECIMAL(12, 3) NULL,
    ADD COLUMN `returnedQty` DECIMAL(12, 3) NULL,
    ADD COLUMN `approvedQty` DECIMAL(12, 3) NULL,
    ADD COLUMN `approvedBy` VARCHAR(191) NULL;

CREATE INDEX `InventoryTransaction_eventId_idx` ON `InventoryTransaction`(`eventId`);

ALTER TABLE `StockLot`
    ADD COLUMN `consumptionPriority` INT NOT NULL DEFAULT 1,
    ADD COLUMN `isReturnedStock` BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN `originalLotId` CHAR(36) NULL,
    ADD COLUMN `originalIssueTransactionId` CHAR(36) NULL,
    ADD COLUMN `returnTransactionId` CHAR(36) NULL,
    ADD COLUMN `materialReturnId` CHAR(36) NULL,
    ADD COLUMN `approvedById` CHAR(36) NULL,
    ADD COLUMN `approvedAt` DATETIME(3) NULL;

CREATE INDEX `StockLot_consumption_idx` ON `StockLot`(`foodItemId`, `status`, `consumptionPriority`, `receivedDate`, `createdAt`);
CREATE INDEX `StockLot_originalLotId_idx` ON `StockLot`(`originalLotId`);
CREATE INDEX `StockLot_materialReturnId_idx` ON `StockLot`(`materialReturnId`);

ALTER TABLE `StockLot` ADD CONSTRAINT `StockLot_approvedById_fkey`
    FOREIGN KEY (`approvedById`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE `StockLot` ADD CONSTRAINT `StockLot_originalLotId_fkey`
    FOREIGN KEY (`originalLotId`) REFERENCES `StockLot`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE `MaterialReturn`
    ADD COLUMN `reviewedById` CHAR(36) NULL,
    ADD COLUMN `rejectionReason` TEXT NULL,
    ADD COLUMN `adminRemarks` TEXT NULL,
    ADD COLUMN `totalEstimatedValue` DECIMAL(14, 2) NULL,
    ADD COLUMN `totalApprovedValue` DECIMAL(14, 2) NULL;

ALTER TABLE `MaterialReturn` ADD CONSTRAINT `MaterialReturn_reviewedById_fkey`
    FOREIGN KEY (`reviewedById`) REFERENCES `User`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE `MaterialReturnItem`
    ADD COLUMN `consumedQuantity` DECIMAL(12, 3) NOT NULL DEFAULT 0,
    ADD COLUMN `originalUnitCost` DECIMAL(12, 2) NULL,
    ADD COLUMN `estimatedReturnValue` DECIMAL(14, 2) NULL,
    ADD COLUMN `approvedReturnValue` DECIMAL(14, 2) NULL,
    ADD COLUMN `originalLotId` CHAR(36) NULL,
    ADD COLUMN `originalIssueTransactionId` CHAR(36) NULL;
