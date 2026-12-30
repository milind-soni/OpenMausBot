cask "openmausbot" do
  arch arm: "arm64", intel: "x64"

  version "0.1.227"
  sha256 arm:   "5748aa4f0da84f7007ae1ccff3c5875c26705972575debd58f62f929daba585b",
         intel: "35f7b67341fcb22af5c626a5ca815144b78e69eaf8e496428b755b9bb2a4e94a"

  url "https://github.com/milind-soni/OpenMausBot/releases/download/v#{version}/OpenMausBot-#{version}-#{arch}.dmg"
  name "OpenMausBot"
  desc "Desktop workspace for AI assistants"
  homepage "https://github.com/milind-soni/OpenMausBot"

  auto_updates true
  depends_on macos: :monterey

  app "OpenMausBot.app"
end
