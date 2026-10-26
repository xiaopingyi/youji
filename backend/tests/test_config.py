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
