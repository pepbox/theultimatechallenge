/**
 * One-time migration: rewrite stored AWS S3 file URLs in MongoDB to Google Cloud Storage URLs.
 *
 * Run AFTER the files were copied from S3 to the GCS bucket (Storage Transfer Service),
 * with identical object keys.
 *
 * Fields rewritten:
 *   - questions.questionImageUrl
 *   - theultimatechallenges.companyLogo
 *   - teams.questionStatus[].answerUrl
 *
 * Each URL is only rewritten when the object is confirmed to exist in the GCS bucket.
 * URLs whose file is missing are left untouched and listed in the report.
 *
 * Usage (from Backend/):
 *   node scripts/migrate-s3-urls-to-gcs.js              # dry run (default): report only, no writes
 *   node scripts/migrate-s3-urls-to-gcs.js --apply      # write changes
 *   node scripts/migrate-s3-urls-to-gcs.js --env .env.production   # pick an env file
 *
 * Needs: MONGO_URI, GCS_BUCKET_NAME, and GCS read access
 * (`gcloud auth application-default login` or GOOGLE_APPLICATION_CREDENTIALS).
 */

const path = require('path');
const fs = require('fs');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const envIdx = args.indexOf('--env');
const envFile = envIdx !== -1 ? args[envIdx + 1] : '.env';
require('dotenv').config({ path: path.resolve(__dirname, '..', envFile) });

const mongoose = require('mongoose');
const Question = require('../modules/theUltimateChallenge/models/questionSchema');
const Team = require('../modules/theUltimateChallenge/models/teamSchema');
const TheUltimateChallenge = require('../modules/theUltimateChallenge/models/TheUltimateChallenge');
const {
  getBucketName,
  getPublicUrl,
  getKeyCandidatesFromUrl,
  listObjects,
} = require('../services/storage/storageService');

const S3_URL = /amazonaws\.com/i;

// Every key in the bucket, loaded once with a single paginated listing
// (one exists() call per URL is far too slow for thousands of answers).
let bucketKeys = null;
const loadBucketKeys = async () => {
  const objects = await listObjects('');
  bucketKeys = new Set(objects.map((o) => o.Key));
  console.log(`Objects in bucket: ${bucketKeys.size}`);
};
const cachedExists = async (key) => bucketKeys.has(key);

/** Returns { newUrl } when resolvable, or { missing: [candidate keys] }. */
const resolveUrl = async (oldUrl) => {
  const candidates = getKeyCandidatesFromUrl(oldUrl);
  if (!candidates.length) return { missing: [], unparseable: true };
  for (const key of candidates) {
    if (await cachedExists(key)) return { newUrl: getPublicUrl(key) };
  }
  return { missing: candidates };
};

const report = { questions: [], logos: [], answers: [], missing: [] };

const handle = async (bucket, ref, oldUrl) => {
  const res = await resolveUrl(oldUrl);
  if (res.newUrl) {
    report[bucket].push({ ...ref, oldUrl, newUrl: res.newUrl });
    return res.newUrl;
  }
  report.missing.push({ type: bucket, ...ref, oldUrl, triedKeys: res.missing, unparseable: !!res.unparseable });
  return null;
};

async function main() {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set');
  console.log(`Mode: ${APPLY ? 'APPLY (writing changes)' : 'DRY RUN (no writes)'}`);
  console.log(`Env file: ${envFile}`);
  console.log(`Target bucket: gs://${getBucketName()}`);

  await mongoose.connect(process.env.MONGO_URI);
  console.log(`MongoDB connected: ${mongoose.connection.host}`);
  await loadBucketKeys();
  console.log('');

  // 1. Question images
  const questions = await Question.find({ questionImageUrl: S3_URL }).select('questionImageUrl').lean();
  console.log(`Questions with S3 image URLs: ${questions.length}`);
  for (const q of questions) {
    const newUrl = await handle('questions', { id: String(q._id) }, q.questionImageUrl);
    if (newUrl && APPLY) {
      await Question.updateOne({ _id: q._id }, { $set: { questionImageUrl: newUrl } });
    }
  }

  // 2. Session logos
  const sessions = await TheUltimateChallenge.find({ companyLogo: S3_URL }).select('companyLogo').lean();
  console.log(`Sessions with S3 logo URLs: ${sessions.length}`);
  for (const s of sessions) {
    const newUrl = await handle('logos', { id: String(s._id) }, s.companyLogo);
    if (newUrl && APPLY) {
      await TheUltimateChallenge.updateOne({ _id: s._id }, { $set: { companyLogo: newUrl } });
    }
  }

  // 3. Team answer uploads
  const teams = await Team.find({ 'questionStatus.answerUrl': S3_URL }).select('questionStatus._id questionStatus.answerUrl').lean();
  let answerCount = 0;
  for (const t of teams) {
    for (const qs of t.questionStatus) {
      if (!qs.answerUrl || !S3_URL.test(qs.answerUrl)) continue;
      answerCount++;
      const newUrl = await handle('answers', { teamId: String(t._id), questionStatusId: String(qs._id) }, qs.answerUrl);
      if (newUrl && APPLY) {
        await Team.updateOne(
          { _id: t._id, 'questionStatus._id': qs._id },
          { $set: { 'questionStatus.$.answerUrl': newUrl } }
        );
      }
    }
  }
  console.log(`Team answers with S3 URLs: ${answerCount} (in ${teams.length} teams)\n`);

  const reportPath = path.resolve(
    __dirname,
    `s3-to-gcs-report-${APPLY ? 'apply' : 'dryrun'}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
  );
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

  console.log('──────── Summary ────────');
  console.log(`Question images ${APPLY ? 'updated' : 'to update'}: ${report.questions.length}`);
  console.log(`Logos ${APPLY ? 'updated' : 'to update'}:           ${report.logos.length}`);
  console.log(`Answers ${APPLY ? 'updated' : 'to update'}:         ${report.answers.length}`);
  console.log(`NOT found in GCS (left unchanged): ${report.missing.length}`);
  if (report.missing.length) {
    report.missing.slice(0, 10).forEach((m) => console.log(`  - [${m.type}] ${m.oldUrl}`));
    if (report.missing.length > 10) console.log(`  ... and ${report.missing.length - 10} more`);
  }
  console.log(`\nFull report: ${reportPath}`);
  if (!APPLY) console.log('Dry run only. Re-run with --apply to write these changes.');
}

main()
  .catch((err) => {
    console.error('Migration failed:', err);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
