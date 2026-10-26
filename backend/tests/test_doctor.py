import json
from pathlib import Path
import socket
import tempfile
import unittest

from ops_agent.config import Settings
from ops_agent.doctor import CheckStatus, build_report, is_ssh_agent_socket


class DoctorTests(unittest.TestCase):
    def test_ready_with_one_provider_and_ssh_agent(self) -> None:
        settings = Settings.from_env(
            {
                "OPENAI_API_KEY": "secret-value",
                "SSH_AUTH_SOCK": "/tmp/agent.sock",
            }
        )

        report = build_report(
            settings,
            python_version=(3, 11, 0),
            node_version=(20, 0, 0),
            ssh_socket_exists=True,
        )

        self.assertTrue(report.ready)
        self.assertEqual(report.checks[2].status, CheckStatus.PASS)
        self.assertEqual(report.checks[3].status, CheckStatus.WARN)
        self.assertNotIn("secret-value", report.to_text())
        self.assertNotIn("secret-value", report.to_json())

    def test_not_ready_when_requirements_are_missing(self) -> None:
        report = build_report(
            Settings.from_env({}),
            python_version=(3, 10, 9),
            node_version=None,
            ssh_socket_exists=False,
        )

        self.assertFalse(report.ready)
        failures = {check.name for check in report.checks if check.status is CheckStatus.FAIL}
        self.assertEqual(failures, {"Python", "Node.js", "LLM provider", "SSH agent"})

    def test_ssh_agent_path_must_be_a_unix_socket(self) -> None:
        with tempfile.TemporaryDirectory(dir="/tmp") as temp_dir:
            regular_file = Path(temp_dir) / "regular-file"
            regular_file.touch()
            self.assertFalse(is_ssh_agent_socket(str(regular_file)))

            socket_path = Path(temp_dir) / "agent.sock"
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as agent_socket:
                agent_socket.bind(str(socket_path))
                self.assertTrue(is_ssh_agent_socket(str(socket_path)))

    def test_json_output_is_machine_readable(self) -> None:
        report = build_report(
            Settings.from_env(
                {
                    "GEMINI_API_KEY": "secret-value",
                    "SSH_AUTH_SOCK": "/tmp/agent.sock",
                }
            ),
            python_version=(3, 12, 1),
            node_version=(24, 3, 0),
            ssh_socket_exists=True,
        )

        payload = json.loads(report.to_json())
        self.assertTrue(payload["ready"])
        self.assertEqual(payload["checks"][0]["status"], "PASS")


if __name__ == "__main__":
    unittest.main()
