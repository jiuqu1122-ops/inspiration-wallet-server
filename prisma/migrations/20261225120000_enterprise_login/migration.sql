CREATE TABLE "EnterpriseLogin" (
    "memberId" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    CONSTRAINT "EnterpriseLogin_pkey" PRIMARY KEY ("memberId"),
    CONSTRAINT "EnterpriseLogin_username_format" CHECK ("username" ~ '^[a-z0-9][a-z0-9._-]{2,31}$'),
    CONSTRAINT "EnterpriseLogin_memberId_fkey" FOREIGN KEY ("memberId")
        REFERENCES "EnterpriseMember"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "EnterpriseLogin_username_key" ON "EnterpriseLogin"("username");
