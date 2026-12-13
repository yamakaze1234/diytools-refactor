"""本机 ERP 操作互斥：库存、成本读取与套餐匹配共用同一操作锁。"""
import os
import stat
from pathlib import Path


class OperationBusy(Exception):
    pass


def check_operation_path(path, *, create_parents=False):
    """从卷根逐级 lstat，先拒绝目录联接和其它重解析点，再检查或创建下一级。"""
    if '..' in path.parts:
        raise OSError('ERP 运行路径不能包含上级跳转')
    path = path.absolute()
    for node in (*reversed(path.parents), path):
        try:
            info = node.lstat()
        except FileNotFoundError:
            if node == path:
                return
            if not create_parents:
                raise
            node.mkdir(exist_ok=True)
            info = node.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise OSError('ERP 运行目录含链接')
        if node == path:
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise OSError('ERP 运行文件异常')
        elif not stat.S_ISDIR(info.st_mode):
            raise OSError('ERP 运行目录异常')


class OperationLock:
    def __init__(self, root):
        self.root, self.stream = Path(root), None

    def __enter__(self):
        # 锁文件长期保留，互斥由操作系统持有，进程退出后自动释放。
        lock = self.root / 'operation.lock'
        try:
            check_operation_path(lock, create_parents=True)
            self.stream = lock.open('a+b')
        except OSError:
            raise OperationBusy('ERP 运行路径不安全或锁文件不可访问，已停止操作。') from None
        try:
            if os.fstat(self.stream.fileno()).st_size == 0:
                self.stream.write(b'0')
                self.stream.flush()
            self.stream.seek(0)
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(self.stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            self.stream.close()
            self.stream = None
            raise OperationBusy('ERP 正在同步库存、读取成本或匹配套餐，请等待当前操作结束。') from None
        return self

    def __exit__(self, *_):
        if self.stream:
            self.stream.seek(0)
            if os.name == 'nt':
                import msvcrt
                msvcrt.locking(self.stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.stream.fileno(), fcntl.LOCK_UN)
            self.stream.close()
