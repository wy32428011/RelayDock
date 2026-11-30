"""CI 在接触真实 Gitee 凭据前检查安装包白名单。"""

from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from sync_gitee import expected_hashes, installer_names


class InstallersTest(unittest.TestCase):
    tag = 'v0.1.7'
    x64 = 'RelayDock-0.1.7-win-x64.exe'
    arm64 = 'RelayDock-0.1.7-win-arm64.exe'
    digest = 'ab' * 32

    def test_only_versioned_windows_installers(self):
        manifest = '\r\n'.join(f'{self.digest}  {name}' for name in
                               (self.x64, self.arm64, 'ci.zip', 'old.exe', 'BUILD.json'))
        self.assertEqual(expected_hashes(self.tag, manifest),
                         {self.x64: self.digest, self.arm64: self.digest})

    def test_missing_or_duplicate_architecture_fails(self):
        x64 = f'{self.digest} *{self.x64}\n'
        for manifest in (x64, x64 * 2 + f'{self.digest}  {self.arm64}'):
            with self.subTest(manifest=manifest), self.assertRaises(ValueError):
                expected_hashes(self.tag, manifest)

    def test_invalid_tags_are_not_paths_or_patterns(self):
        for tag in ('../v0.1.7', 'v0.1.*', '--help'):
            with self.assertRaises(ValueError):
                installer_names(tag)


if __name__ == '__main__':
    unittest.main()
