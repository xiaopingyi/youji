"""PyInstaller 入口：保持与 ops-agent 命令行一致。"""

import multiprocessing
import sys

from ops_agent.cli import main

if __name__ == "__main__":
    multiprocessing.freeze_support()
    sys.exit(main())
