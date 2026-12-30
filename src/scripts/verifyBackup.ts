import { verifyBackup } from "../services/instanceBackup.service";

verifyBackup(process.argv[2] ?? "")
  .then((problems) => {
    console.log(problems.length ? problems.join("\n") : "Copia íntegra");
    process.exit(problems.length ? 1 : 0);
  })
  .catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
