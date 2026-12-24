cask "openmausbot" do
  arch arm: "arm64", intel: "x64"

  version "0.1.216"
  sha256 arm:   "fdd73aa35630fa390af939e716553578654e607687d5b18025f72826804e744b",
         intel: "8c5526fbec8507c6d8b15c21bd354e84b78e449f6dac476f9056b81fd612b389"

  url "https://github.com/milind-soni/OpenMausBot/releases/download/v#{version}/OpenMausBot-#{version}-#{arch}.dmg"
  name "OpenMausBot"
  desc "Desktop workspace for AI assistants"
  homepage "https://github.com/milind-soni/OpenMausBot"

  auto_updates true
  depends_on macos: :monterey

  app "OpenMausBot.app"
end
