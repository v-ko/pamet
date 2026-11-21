import os

# Deprecated Qt desktop action recordings; they import removed sivkit modules.
collect_ignore = ["actions"]


def pytest_configure(config):
    os.environ["LOGLEVEL"] = "DEBUG"
