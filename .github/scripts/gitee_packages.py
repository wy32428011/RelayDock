"""可选的 Gitee LFS 存储：临时仓库只包含本版本的两个安装包指针。"""

import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import quote


def upload_lfs(target, tag, files, login):
    base = f'https://gitee.com/{quote(target, safe="/")}'
    ref = f'refs/heads/installers-{tag}'
    with TemporaryDirectory(prefix='gitee-installers-git-') as directory:
        repo = Path(directory)
        env = {**os.environ, 'GIT_TERMINAL_PROMPT': '0', 'GITEE_LOGIN': login,
               'GIT_LFS_SKIP_SMUDGE': '1', 'GIT_LFS_SKIP_PUSH': ''}

        def git(*args, data=None, stdin=None):
            source = {'input': data} if data is not None else {'stdin': stdin}
            return subprocess.check_output(['git', *args], cwd=repo, env=env, **source).strip()

        def stage(name, content):
            blob = git('hash-object', '-w', '--stdin', data=content).decode()
            git('update-index', '--add', '--cacheinfo', f'100644,{blob},{name}')

        git('init', '--quiet')
        git('config', 'core.hooksPath', '/dev/null')
        git('config', 'credential.helper', '')
        git('config', 'credential.https://gitee.com.helper',
            '!f() { if test "$1" = get; then printf "username=%s\\npassword=%s\\n" "$GITEE_LOGIN" "$GITEE_TOKEN"; fi; }; f')
        git('remote', 'add', 'gitee', base + '.git')
        for key in ('lfsurl', 'lfspushurl'):
            git('config', f'remote.gitee.{key}', base + '.git/info/lfs')
        git('config', 'lfs.allowincompletepush', 'false')
        parent = None
        if git('ls-remote', '--refs', 'gitee', ref):
            git('fetch', '--quiet', '--no-tags', 'gitee', ref)
            parent = git('rev-parse', 'FETCH_HEAD').decode()
            names = set(git('ls-tree', '-z', '--name-only', parent).decode().rstrip('\0').split('\0'))
            if names != {'.gitattributes', *(p.name for p in files)}:
                raise RuntimeError(f'Gitee 已有非安装包分支 {ref}，不覆盖。')
        stage('.gitattributes', b'*.exe filter=lfs diff=lfs merge=lfs -text\n')
        for path, digest in files.items():
            with path.open('rb') as data:
                pointer = git('lfs', 'clean', '--', path.name, stdin=data) + b'\n'
            if pointer != (f'version https://git-lfs.github.com/spec/v1\noid sha256:{digest}\n'
                           f'size {path.stat().st_size}\n').encode():
                raise RuntimeError(f'LFS 指针与 GitHub 原包不匹配：{path.name}')
            git('lfs', 'push', '--object-id', 'gitee', digest)
            stage(path.name, pointer)
        tree = git('write-tree').decode()
        commit = parent
        if not parent or git('rev-parse', f'{parent}^{{tree}}').decode() != tree:
            parents = ['-p', parent] if parent else []
            commit = git('-c', 'user.name=github-actions[bot]', '-c', 'user.email=github-actions[bot]@users.noreply.github.com',
                         'commit-tree', tree, *parents, '-m', f'{tag} Windows 安装包').decode()
            git('push', 'gitee', f'{commit}:{ref}')  # 只允许快进，不改目标默认分支。
        # 返回稳定下载入口，不发布文件预览页或会过期的 CDN 签名地址；调用方回读原包。
        return commit, {p.name: f'{base}/raw/{commit}/{quote(p.name)}' for p in files}
