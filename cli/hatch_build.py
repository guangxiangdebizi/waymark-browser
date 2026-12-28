"""Bundle the committed desktop source, without build output or local files."""

from pathlib import Path
import subprocess
import tempfile

from hatchling.builders.hooks.plugin.interface import BuildHookInterface


ARCHIVE = Path("src/waymark_browser/app-source.tar.gz")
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
        if not (repo / ".git").exists():
            return
        self.archive_dir = tempfile.TemporaryDirectory()
        archive = Path(self.archive_dir.name) / ARCHIVE.name
        subprocess.run(["git", "archive", "--format=tar.gz", "--prefix=waymark-browser/",
                        f"--output={archive}", "HEAD", "--", *APP_PATHS], cwd=repo, check=True)
        destination = f"waymark_browser/{ARCHIVE.name}" if self.target_name == "wheel" else ARCHIVE.as_posix()
        build_data["force_include"][str(archive)] = destination

    def finalize(self, version, build_data, artifact_path):
        if self.archive_dir is not None:
            self.archive_dir.cleanup()
