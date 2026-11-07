import unittest

from ops_agent.config import Settings


class SettingsTests(unittest.TestCase):
    def test_reads_only_non_empty_values(self) -> None:
        settings = Settings.from_env(
            {
                "OPENAI_API_KEY": "  openai-secret  ",
                "ANTHROPIC_API_KEY": "",
                "GEMINI_API_KEY": "gemini-secret",
                "SSH_AUTH_SOCK": " /tmp/agent.sock ",
            }
        )

        self.assertEqual(settings.configured_providers, ("OpenAI", "Gemini"))
        self.assertEqual(settings.ssh_auth_sock, "/tmp/agent.sock")

    def test_worker_concurrency_is_clamped(self) -> None:
        self.assertEqual(
            Settings.from_env({"OPS_AGENT_WORKER_CONCURRENCY": "3"}).worker_concurrency,
            3,
        )
        self.assertEqual(
            Settings.from_env({"OPS_AGENT_WORKER_CONCURRENCY": "99"}).worker_concurrency,
            32,
        )
        self.assertEqual(
            Settings.from_env({"OPS_AGENT_WORKER_CONCURRENCY": "0"}).worker_concurrency,
            1,
        )

    def test_repr_does_not_expose_secrets(self) -> None:
        settings = Settings.from_env(
            {
                "OPENAI_API_KEY": "openai-secret",
                "ANTHROPIC_API_KEY": "anthropic-secret",
                "GEMINI_API_KEY": "gemini-secret",
            }
        )

        rendered = repr(settings)
        self.assertNotIn("openai-secret", rendered)
        self.assertNotIn("anthropic-secret", rendered)
        self.assertNotIn("gemini-secret", rendered)


if __name__ == "__main__":
    unittest.main()
