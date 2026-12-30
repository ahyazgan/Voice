-- WhatsApp yazılı teyit: kişi izni + gönderim kaydı.
ALTER TABLE "FreightContact" ADD COLUMN "waOptIn" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "FreightMessage" (
    "id" TEXT NOT NULL,
    "loadId" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "error" TEXT,
    "waMessageId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FreightMessage_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "FreightMessage_loadId_createdAt_idx" ON "FreightMessage"("loadId", "createdAt");
ALTER TABLE "FreightMessage" ADD CONSTRAINT "FreightMessage_loadId_fkey" FOREIGN KEY ("loadId") REFERENCES "Load"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FreightMessage" ADD CONSTRAINT "FreightMessage_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "FreightContact"("id") ON DELETE CASCADE ON UPDATE CASCADE;
