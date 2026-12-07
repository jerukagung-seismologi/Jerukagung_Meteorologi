import { firestore } from "./FirebaseConfig";
import { doc, getDoc, collection, getDocs } from "firebase/firestore";

export interface SeasonDataset {
  metadata?: any;
  overlays?: any[];
  hujan?: any[];
  kemarau?: any[];
}

const catalogCache = new Map<string, any>();
const seasonDataCache = new Map<string, any>();

const ARCHIVE_BLOB_BASE_URL = (
  process.env.NEXT_PUBLIC_ARCHIVE_BLOB_BASE_URL ||
  "https://orqkheqtttvjddzg.public.blob.vercel-storage.com/data"
).replace(/\/$/, "");

const DEFAULT_DASARIAN_LABELS = [
  "Jan I", "Jan II", "Jan III", "Feb I", "Feb II", "Feb III",
  "Mar I", "Mar II", "Mar III", "Apr I", "Apr II", "Apr III",
  "Mei I", "Mei II", "Mei III", "Jun I", "Jun II", "Jun III",
  "Jul I", "Jul II", "Jul III", "Agu I", "Agu II", "Agu III",
  "Sep I", "Sep II", "Sep III", "Okt I", "Okt II", "Okt III",
  "Nov I", "Nov II", "Nov III", "Des I", "Des II", "Des III",
];

function hydrateSeasonDataset(dataset: any): SeasonDataset {
  if (!dataset || typeof dataset !== "object") return dataset;
  const templates = Array.isArray(dataset.metadata?.katam_templates)
    ? dataset.metadata.katam_templates
    : null;
  const chartLabels = Array.isArray(dataset.metadata?.chart_labels)
    ? dataset.metadata.chart_labels
    : DEFAULT_DASARIAN_LABELS;

  for (const key of ["hujan", "kemarau"] as const) {
    const records = dataset[key];
    if (!Array.isArray(records)) continue;
    for (const r of records) {
      if (r && r.chart && !Array.isArray(r.chart.labels)) {
        r.chart.labels = chartLabels;
      }
      if (r && !r.katam && templates && typeof r.katam_id === "number" && templates[r.katam_id]) {
        r.katam = templates[r.katam_id];
      }
    }
  }
  return dataset;
}

/**
 * Mengambil data master katalog musim dari Cloud Firestore
 * dengan fallback otomatis ke /data/musim_catalog.json (atau /data/purworejo/musim_catalog.json) jika offline/gagal.
 */
export async function getSeasonalCatalog(kabupaten: string = "kebumen"): Promise<any> {
  const kab = (kabupaten || "kebumen").toLowerCase();
  if (catalogCache.has(kab)) return catalogCache.get(kab);

  const collectionName = `musim_${kab}`;
  try {
    const docRef = doc(firestore, collectionName, "catalog");
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      const data = snap.data();
      catalogCache.set(kab, data);
      return data;
    }
  } catch (err) {
    console.warn(`[Firestore] Gagal memuat katalog ${kab} dari Firestore, menggunakan fallback JSON:`, err);
  }

  // Fallback ke berkas lokal modular per kabupaten
  const fallbackPath = `/data/${kab}/musim_catalog.json`;
  let res = await fetch(fallbackPath);
  if (!res.ok) {
    // Backward compatibility fallback jika file berada di root
    res = await fetch("/data/musim_catalog.json");
  }
  if (!res.ok) throw new Error(`Gagal mengambil master katalog musim untuk ${kab}.`);
  const data = await res.json();
  catalogCache.set(kab, data);
  return data;
}

/**
 * Mengambil data musim (aktif 2026/2027 maupun 26 tahun arsip 2000–2025) langsung dari Cloud Firestore
 * (Chunked Architecture: ~17-27 reads per musim) dengan rekonstruksi otomatis untuk dataset kecamatan dan desa.
 * Dilengkapi graceful fallback ganda ke berkas JSON lokal di CDN.
 */
export async function getSeasonData(
  seasonId = "2026_2027",
  folder = "",
  kabupaten: string = "kebumen"
): Promise<{
  kecDataset: SeasonDataset;
  desaDataset: SeasonDataset | null;
  source: "firestore" | "fallback_json";
}> {
  const kab = (kabupaten || "kebumen").toLowerCase();
  const cacheKey = `${kab}_${seasonId}_${folder}`;
  if (seasonDataCache.has(cacheKey)) {
    return seasonDataCache.get(cacheKey);
  }

  let result: {
    kecDataset: SeasonDataset;
    desaDataset: SeasonDataset | null;
    source: "firestore" | "fallback_json";
  };

  const collectionName = `musim_${kab}`;

  try {
    const seasonDocRef = doc(firestore, collectionName, seasonId);
    const seasonSnap = await getDoc(seasonDocRef);

    if (seasonSnap.exists()) {
      const overview = seasonSnap.data();
      const kecColRef = collection(firestore, collectionName, seasonId, "kecamatan");
      const kecSnaps = await getDocs(kecColRef);

      if (!kecSnaps.empty) {
        const hujanKec: any[] = [];
        const kemarauKec: any[] = [];
        const hujanDesa: any[] = [];
        const kemarauDesa: any[] = [];

        kecSnaps.forEach((d) => {
          const chunk = d.data();
          if (chunk.hujan && Object.keys(chunk.hujan).length > 0) {
            hujanKec.push(chunk.hujan);
          }
          if (chunk.kemarau && Object.keys(chunk.kemarau).length > 0) {
            kemarauKec.push(chunk.kemarau);
          }
          if (Array.isArray(chunk.desa_hujan)) {
            hujanDesa.push(...chunk.desa_hujan);
          }
          if (Array.isArray(chunk.desa_kemarau)) {
            kemarauDesa.push(...chunk.desa_kemarau);
          }
        });

        const kecDataset = hydrateSeasonDataset({
          metadata: overview.metadata,
          overlays: overview.overlays,
          hujan: hujanKec,
          kemarau: kemarauKec,
        });

        const desaDataset = hydrateSeasonDataset({
          metadata: overview.metadata,
          hujan: hujanDesa,
          kemarau: kemarauDesa,
        });

        result = {
          kecDataset,
          desaDataset,
          source: "firestore",
        };
        seasonDataCache.set(cacheKey, result);
        return result;
      }
    }
  } catch (err) {
    console.warn(`[Firestore] Gagal memuat musim ${seasonId} (${kab}) dari Firestore, beralih ke fallback JSON:`, err);
  }

  // Fallback ganda ke Vercel Blob CDN (arsip) atau JSON statis lokal modular per kabupaten (aktif)
  const cleanFolder = (folder || "").replace(/^\/+|\/+$/g, "");
  const isArchive = cleanFolder.startsWith("arsip");
  const primaryBase = isArchive
    ? `${ARCHIVE_BLOB_BASE_URL}/${kab}/${cleanFolder}`
    : cleanFolder
      ? `/data/${kab}/${cleanFolder}`
      : `/data/${kab}`;

  let [kecRes, desaRes] = await Promise.all([
    fetch(`${primaryBase}/prediksi_musim.json`).catch(() => null),
    fetch(`${primaryBase}/prediksi_musim_desa.json`).catch(() => null),
  ]);

  if ((!kecRes || !kecRes.ok) && isArchive) {
    const localBase = `/data/${kab}/${cleanFolder}`;
    [kecRes, desaRes] = await Promise.all([
      fetch(`${localBase}/prediksi_musim.json`).catch(() => null),
      fetch(`${localBase}/prediksi_musim_desa.json`).catch(() => null),
    ]);
  }

  if (!kecRes || !kecRes.ok) throw new Error(`Gagal memuat dataset prediksi musim (${seasonId}) untuk ${kab}.`);
  const kecDataset = hydrateSeasonDataset(await kecRes.json());
  const desaDataset = desaRes && desaRes.ok ? hydrateSeasonDataset(await desaRes.json()) : null;

  result = {
    kecDataset,
    desaDataset,
    source: "fallback_json",
  };
  seasonDataCache.set(cacheKey, result);
  return result;
}

/** Alias untuk kompatibilitas ke belakang */
export const getActiveSeasonData = getSeasonData;
