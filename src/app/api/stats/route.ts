import { handler } from "@/lib/api";
import { storageBackend } from "@/lib/storage";
import { AsrModel, Dataset, Run } from "@/lib/schemas";

export const GET = handler(async () => {
  const [models, datasets, runs, recent] = await Promise.all([
    AsrModel.countDocuments(),
    Dataset.countDocuments(),
    Run.countDocuments(),
    Run.find().sort({ createdAt: -1 }).limit(8).populate("datasetId", "name").lean(),
  ]);
  return Response.json({ models, datasets, runs, recent, storage: storageBackend() });
});
