-- Hinton Retail — Phase 4 fix: quotation revision snapshots.
-- The UNIQUE (quotation_id, revision) constraint blocked lifecycle snapshots:
-- revise writes revision N ('revised'), then send/accept/reject each snapshot
-- the SAME revision N with their own action and hit the unique key, which the
-- error mapper turned into a 409. One snapshot per (revision, action) is the
-- correct uniqueness: created@1, revised@2, sent@2, accepted@2, converted@2.
-- PostgreSQL >= 12 compatible.

ALTER TABLE quotation_revisions
  DROP CONSTRAINT quotation_revisions_quotation_id_revision_key;

ALTER TABLE quotation_revisions
  ADD CONSTRAINT quotation_revisions_unique_snapshot
  UNIQUE (quotation_id, revision, action);

-- ============ Down ============
-- ALTER TABLE quotation_revisions DROP CONSTRAINT quotation_revisions_unique_snapshot;
-- ALTER TABLE quotation_revisions ADD CONSTRAINT quotation_revisions_quotation_id_revision_key UNIQUE (quotation_id, revision);
