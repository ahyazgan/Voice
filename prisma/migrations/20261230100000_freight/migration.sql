-- Nakliye robotu tabloları (tahsilat tablolarına dokunmaz).

-- CreateEnum
CREATE TYPE "FreightContactType" AS ENUM ('CARRIER', 'CUSTOMER');
CREATE TYPE "LoadStatus" AS ENUM ('NEW', 'SOURCING', 'QUOTED', 'ACCEPTED', 'ASSIGNED', 'IN_TRANSIT', 'DELIVERED', 'CANCELLED');
CREATE TYPE "OfferStatus" AS ENUM ('ASKED', 'OFFERED', 'DECLINED', 'NO_ANSWER');

-- CreateTable
CREATE TABLE "FreightContact" (
    "id" TEXT NOT NULL,
    "type" "FreightContactType" NOT NULL,
    "name" TEXT NOT NULL,
    "companyName" TEXT,
    "phoneE164" TEXT NOT NULL,
    "vehicleTypes" TEXT,
    "regions" TEXT,
    "iysRejected" BOOLEAN NOT NULL DEFAULT false,
    "doNotCall" BOOLEAN NOT NULL DEFAULT false,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "FreightContact_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Load" (
    "id" TEXT NOT NULL,
    "seq" SERIAL NOT NULL,
    "status" "LoadStatus" NOT NULL DEFAULT 'NEW',
    "source" TEXT NOT NULL DEFAULT 'MANUAL',
    "customerId" TEXT,
    "cargoType" TEXT,
    "vehicleType" TEXT,
    "tonnageTon" DOUBLE PRECISION,
    "pickup" TEXT,
    "dropoff" TEXT,
    "loadDate" TEXT,
    "notes" TEXT,
    "internalNotes" TEXT,
    "customerPriceTRY" INTEGER,
    "customerPriceUnit" TEXT,
    "customerVatIncluded" BOOLEAN,
    "counterOfferTRY" INTEGER,
    "assignedOfferId" TEXT,
    "plate" TEXT,
    "driverName" TEXT,
    "driverPhone" TEXT,
    "trackingStatus" TEXT,
    "locationText" TEXT,
    "etaText" TEXT,
    "attention" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Load_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CarrierOffer" (
    "id" TEXT NOT NULL,
    "loadId" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "status" "OfferStatus" NOT NULL DEFAULT 'ASKED',
    "priceTRY" INTEGER,
    "priceUnit" TEXT,
    "vatIncluded" BOOLEAN,
    "availableAt" TEXT,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CarrierOffer_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "FreightCall" (
    "id" TEXT NOT NULL,
    "scenario" TEXT NOT NULL,
    "direction" TEXT NOT NULL DEFAULT 'OUTBOUND',
    "status" "CallStatus" NOT NULL DEFAULT 'QUEUED',
    "outcome" TEXT,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "phoneE164" TEXT,
    "contactId" TEXT,
    "loadId" TEXT,
    "fields" JSONB,
    "transcript" JSONB,
    "durationSec" INTEGER,
    "costTRY" DOUBLE PRECISION,
    "reason" TEXT,
    "scheduledFor" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FreightCall_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "FreightContact_phoneE164_key" ON "FreightContact"("phoneE164");
CREATE INDEX "FreightContact_type_idx" ON "FreightContact"("type");
CREATE UNIQUE INDEX "Load_seq_key" ON "Load"("seq");
CREATE INDEX "Load_status_createdAt_idx" ON "Load"("status", "createdAt");
CREATE UNIQUE INDEX "CarrierOffer_loadId_contactId_key" ON "CarrierOffer"("loadId", "contactId");
CREATE INDEX "FreightCall_phoneE164_startedAt_idx" ON "FreightCall"("phoneE164", "startedAt");
CREATE INDEX "FreightCall_loadId_idx" ON "FreightCall"("loadId");
CREATE INDEX "FreightCall_status_startedAt_idx" ON "FreightCall"("status", "startedAt");
CREATE INDEX "FreightCall_createdAt_idx" ON "FreightCall"("createdAt");

-- AddForeignKey
ALTER TABLE "Load" ADD CONSTRAINT "Load_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "FreightContact"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CarrierOffer" ADD CONSTRAINT "CarrierOffer_loadId_fkey" FOREIGN KEY ("loadId") REFERENCES "Load"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CarrierOffer" ADD CONSTRAINT "CarrierOffer_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "FreightContact"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FreightCall" ADD CONSTRAINT "FreightCall_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "FreightContact"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "FreightCall" ADD CONSTRAINT "FreightCall_loadId_fkey" FOREIGN KEY ("loadId") REFERENCES "Load"("id") ON DELETE SET NULL ON UPDATE CASCADE;
