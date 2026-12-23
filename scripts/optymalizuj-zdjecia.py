"""Optymalizacja zdjec strony: pelne max 1600 px (JPG), karty img/c 960 px i miniatury img/m 420 px (WebP).
Zrodla bez znaku wodnego DocuFreezer leza poza repo (../_oryginaly_czyste, ../wilcza polana). EXIF/GPS nie jest zapisywany.
Uzycie: python scripts/optymalizuj-zdjecia.py [001 002 ...]"""
import glob, os, sys
from concurrent.futures import ProcessPoolExecutor
from PIL import Image, ImageOps
R = os.path.abspath(os.path.join(os.path.dirname(__file__), "..")); UP = os.path.dirname(R)
CZ, WP = os.path.join(UP, "_oryginaly_czyste"), os.path.join(UP, "wilcza polana")
CZYSTE = {"001": "glowne_tarasowe", "002": "IMG_6562", "025": "IMG_6975", "026": "IMG_5470", "027": "IMG_1400", "028": "IMG_5466",
          "029": "IMG_6793", "031": "IMG_1399", "032": "IMG_0123", "033": "glowne_tarasowe", "034": "IMG_1435", "035": "IMG_3276",
          "037": "IMG_4972", "039": "IMG_5547", "040": "IMG_8749", "043": "IMG_9862"}
Z_WP = {"011": "IMG_8801", "012": "IMG_8795", "013": "IMG_9866", "014": "IMG_8767", "015": "IMG_8757", "016": "IMG_8782", "017": "IMG_4357",
        "036": "IMG_4367", "038": "IMG_4977", "041": "IMG_8770", "042": "IMG_8786"}
SG = os.path.join(UP, "sen gajowego")  # tu JPG maja znak wodny w prawych 3% -> przyciecie
PRZYTNIJ = {"018": "IMG_2839", "019": "IMG_2756", "020": "D5EB4946-0386-454C-B54A-838FC44A4D67", "021": "IMG_1433", "022": "IMG_3948", "023": "IMG_2821", "024": "IMG_2843",
            "045": "IMG_0061", "046": "IMG_0227", "047": "IMG_0231", "048": "IMG_1718", "049": "IMG_1721", "050": "IMG_2805"}
NOWE = {"dom-lato": "IMG_0206", "plac-zabaw": "IMG_9096", "chalka": "IMG_6810", "losie": "IMG_1822", "dom-tecza": "IMG_9880"}

def zapisz(im, nazwa):
    def wer(px, katalog, ext, q):
        k = im.copy(); k.thumbnail((px, px), Image.LANCZOS); os.makedirs(katalog, exist_ok=True)
        p = os.path.join(katalog, nazwa + ext)
        k.save(p, quality=q, method=6) if ext == ".webp" else k.save(p, quality=q, optimize=True, progressive=True)
        return os.path.getsize(p) // 1024
    img = os.path.join(R, "img")
    return wer(1600, img, ".jpg", 80), wer(960, os.path.join(img, "c"), ".webp", 76), wer(420, os.path.join(img, "m"), ".webp", 70)

def jedno(z):
    nazwa, src, tnij = z
    im = ImageOps.exif_transpose(Image.open(src)).convert("RGB"); w, h = im.size
    if tnij: im = im.crop((0, 0, int(w * .958), h))
    return nazwa, im.size, zapisz(im, nazwa)

def zadania():
    out = []
    for p in sorted(glob.glob(os.path.join(R, "img", "*.*"))):
        b, e = os.path.splitext(os.path.basename(p)); n = b.split("_")[-1]
        if not (b.startswith("zdjecie_") or b.startswith("lesne_")) or e.lower() not in (".jpg", ".png") or b == "zdjecie_044": continue
        if e == ".png" and n not in ("053", "055"): continue
        zd = b.startswith("zdjecie_")
        src = os.path.join(CZ, CZYSTE[n] + ".jpg") if zd and n in CZYSTE else os.path.join(WP, Z_WP[n] + ".jpg") if zd and n in Z_WP else os.path.join(SG, PRZYTNIJ[n] + ".jpg") if zd and n in PRZYTNIJ else os.path.join(UP, "Relax", "IMG_1498.jpg") if b == "zdjecie_030" else p
        out.append((b, src, zd and n in PRZYTNIJ))
    return out + [(k, os.path.join(CZ, v + ".jpg"), False) for k, v in NOWE.items()]

if __name__ == "__main__":
    z = [x for x in zadania() if len(sys.argv) < 2 or any(a in x[0] for a in sys.argv[1:])]
    s = [0, 0, 0]
    with ProcessPoolExecutor(4) as ex:
        for n, size, kb in ex.map(jedno, z):
            s = [a + b for a, b in zip(s, kb)]
    print(len(z), "zdjec; razem KB pelne/karty/miniatury:", s)
