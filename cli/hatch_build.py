"""Bundle the committed desktop source, without build output or local files."""

import json
from pathlib import Path
import subprocess
import tempfile
import zipfile

from hatchling.builders.hooks.plugin.interface import BuildHookInterface


ARCHIVE = Path("src/waymark_browser/app-source.tar.gz")
ENGINE = Path("src/waymark_browser/update-engine.zip")
APP_PATHS = ("package.json", "package-lock.json", "tsconfig.json", "LICENSE",
             "README.md", "README.zh-CN.md", "src", "config", "python", "scripts", "skills")
SKILLS = Path("src/waymark_browser/skills")


class CustomBuildHook(BuildHookInterface):
    def initialize(self, version, build_data):
        self.archive_dir = None
        if version == "editable":
            return
        repo = Path(self.root).parent
        # `waymark install-skills` works before the app is set up, so the package holds the skill itself too. A wheel
        # built from the sdist finds it in the sources.
        if (repo / "skills" / "waymark-browser" / "SKILL.md").is_file():
            build_data["force_include"][str(repo / "skills")] = "waymark_browser/skills" if self.target_name == "wheel" else SKILLS.as_posix()
        if (Path(self.root) / ARCHIVE).is_file():
            # Wheels built from the sdist reuse its archive.
            return
        checkout = (repo / ".git").exists()
        paths = repo / "scripts/release-paths.json"
        if not checkout and not paths.is_file():
            return
        self.archive_dir = tempfile.TemporaryDirectory()
        engine = Path(self.archive_dir.name) / ENGINE.name
        build_data["force_include"][str(engine)] = f"waymark_browser/{ENGINE.name}" if self.target_name == "wheel" else ENGINE.as_posix()
        if not checkout:
            # pip can build directly from the release ZIP, which has no Git metadata.
            with zipfile.ZipFile(engine, "w", compression=zipfile.ZIP_DEFLATED) as bundle:
                for name in json.loads(paths.read_bytes())["updateEngine"]:
                    source = (repo / name).resolve(strict=True)
                    source.relative_to(repo.resolve())
                    bundle.write(source, name)
            return
        manifest = json.loads(subprocess.check_output(["git", "show", "HEAD:scripts/release-paths.json"], cwd=repo))
        subprocess.run(["git", "archive", "--format=zip", f"--output={engine}", "HEAD", "--", *manifest["updateEngine"]],
                       cwd=repo, check=True)
        archive = Path(self.archive_dir.name) / ARCHIVE.name
        subprocess.run(["git", "archive", "--format=tar.gz", "--prefix=waymark-browser/",
                        f"--output={archive}", "HEAD", "--", *APP_PATHS], cwd=repo, check=True)
        destination = f"waymark_browser/{ARCHIVE.name}" if self.target_name == "wheel" else ARCHIVE.as_posix()
        build_data["force_include"][str(archive)] = destination

    def finalize(self, version, build_data, artifact_path):
        if self.archive_dir is not None:
            self.archive_dir.cleanup()
