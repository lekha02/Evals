import { Types } from "mongoose";
import { Dataset, Sample } from "./schemas";

export async function refreshDatasetStats(id: string | Types.ObjectId) {
  const oid = new Types.ObjectId(String(id));
  const [agg] = await Sample.aggregate([
    { $match: { datasetId: oid } },
    { $group: { _id: null, n: { $sum: 1 }, dur: { $sum: "$durationSec" } } },
  ]);
  await Dataset.updateOne({ _id: oid }, { sampleCount: agg?.n ?? 0, totalDurationSec: agg?.dur ?? 0 });
}
