import os
import zipfile
import shutil

EXCLUDE_DIRS = {
    'node_modules', '.next', '.git', '.gradle', 'build', '.cxx',
    '__pycache__', '.expo', '.vercel', 'venv', '.idea'
}
EXCLUDE_EXTS = {'.zip', '.apk', '.pyc', '.tar', '.gz'}

def zip_directory(zip_filename, base_dir, subdirs):
    print(f"Creating {zip_filename}...")
    total_files = 0
    with zipfile.ZipFile(zip_filename, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as zipf:
        for subdir in subdirs:
            full_sub = os.path.join(base_dir, subdir)
            if not os.path.exists(full_sub):
                continue
            if os.path.isfile(full_sub):
                zipf.write(full_sub, subdir)
                total_files += 1
                continue
            for root, dirs, files in os.walk(full_sub):
                dirs[:] = [d for d in dirs if d not in EXCLUDE_DIRS]
                for f in files:
                    ext = os.path.splitext(f)[1].lower()
                    if ext in EXCLUDE_EXTS:
                        continue
                    full_p = os.path.join(root, f)
                    rel_p = os.path.relpath(full_p, base_dir)
                    zipf.write(full_p, rel_p)
                    total_files += 1
    size_mb = os.path.getsize(zip_filename) / (1024 * 1024)
    print(f"Done {zip_filename}: {total_files} files, {size_mb:.2f} MB")
    return size_mb

if __name__ == '__main__':
    base_dir = r"C:\Data_SIH"
    
    # 1. Full Submission Zip (Mobile + Web + Backend + Docs)
    sub_zip = os.path.join(base_dir, "NeerNetra_HackFont_Submission.zip")
    zip_directory(sub_zip, base_dir, [
        'mobile', 'web', 'backend',
        'PROJECT.md', 'HACKFONT_PROBLEM_STATEMENT.md', 'JURY_REVIEW_GUIDE_HACKFONT.md'
    ])

    # 2. Web Source Zip
    web_zip = os.path.join(base_dir, "NeerNetra_Web_Source.zip")
    zip_directory(web_zip, base_dir, ['web'])

    # Copy to Downloads and Desktop
    downloads = r"C:\Users\apriy\Downloads"
    desktop = r"C:\Users\apriy\OneDrive\Desktop"
    
    for z in [sub_zip, web_zip]:
        if os.path.exists(downloads):
            shutil.copy2(z, downloads)
        if os.path.exists(desktop):
            shutil.copy2(z, desktop)
    print("Copied updated ZIPs to Downloads and Desktop!")
