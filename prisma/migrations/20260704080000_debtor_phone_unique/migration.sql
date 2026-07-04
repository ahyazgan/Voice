-- Debtor.phoneE164 UNIQUE — KVKK taciz limiti telefon kimliğine bağlanır.
-- Mükerrer telefonlu kayıtlar limiti kayıt-başına bölmesin diye önce
-- birleştirilir: en eski kayıt kalır, doNotCall bayrağı OR'lanır, aramalar
-- kalan kayda taşınır, mükerrerler silinir. Sonra unique indeks kurulur.

-- 1) Opt-out telefon kimliğindedir: aynı telefonun HERHANGİ bir kaydı
--    doNotCall ise kalan kayıt da doNotCall olmalı.
UPDATE "Debtor" d
SET "doNotCall" = true
WHERE NOT d."doNotCall"
  AND EXISTS (
    SELECT 1 FROM "Debtor" o
    WHERE o."phoneE164" = d."phoneE164" AND o.id <> d.id AND o."doNotCall"
  );

-- 2) Aramaları en eski (kalıcı) kayda taşı.
WITH keepers AS (
  SELECT DISTINCT ON ("phoneE164") id, "phoneE164"
  FROM "Debtor"
  ORDER BY "phoneE164", "createdAt" ASC, id ASC
)
UPDATE "Call" c
SET "debtorId" = k.id
FROM "Debtor" d
JOIN keepers k ON k."phoneE164" = d."phoneE164"
WHERE c."debtorId" = d.id AND d.id <> k.id;

-- 3) Mükerrer kayıtları sil (aramaları kalmadı; Restrict engellemez).
WITH keepers AS (
  SELECT DISTINCT ON ("phoneE164") id, "phoneE164"
  FROM "Debtor"
  ORDER BY "phoneE164", "createdAt" ASC, id ASC
)
DELETE FROM "Debtor" d
USING keepers k
WHERE d."phoneE164" = k."phoneE164" AND d.id <> k.id;

-- 4) Normal indeksin yerini unique indeks alır (sorguları da karşılar).
DROP INDEX IF EXISTS "Debtor_phoneE164_idx";
CREATE UNIQUE INDEX "Debtor_phoneE164_key" ON "Debtor"("phoneE164");
